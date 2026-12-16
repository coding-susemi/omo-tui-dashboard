import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { languageOf } from '../coordination/src/i18n.mjs';
import { isChildSession } from '../todo/src/child-guard.mjs';
import { registerTuiModeCommands, createSessionStateStore, resolveStateDir } from './src/commands.mjs';
import { loadConfig, resolveProjectTrust } from './src/config.mjs';
import { createModeLifecycle } from './src/lifecycle.mjs';
import { errorReason, sanitizeText } from './src/lifecycle-scope.mjs';
import { MOD_EVENT_CHANNELS } from './src/mod-contract.mjs';
import { createSessionMods } from './src/session-mods.mjs';
import { createDataSource } from './src/sources.mjs';
import { createModeSurface } from './src/mode-surface.mjs';
import { createQuotaPoller } from './src/quota-limits.mjs';
import { registerBuiltinRenderers } from './src/renderer-registration.mjs';
import { createWidgetSuppression } from './src/widget-suppression.mjs';

async function locale(warn) {
  try {
    const text = await readFile(new URL('./locale.json', import.meta.url), 'utf8');
    return languageOf(JSON.parse(text.replace(/^\uFEFF/, ''))?.language);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.code !== 'ENOENT') warn(`Cannot read locale.json: ${errorReason(error)}`);
    return 'en';
  }
}

const eligible = ctx => ctx?.hasUI === true && ctx.mode === 'tui' &&
  !isChildSession(ctx.sessionManager?.getSessionFile?.());

export default function tuiModes(pi, options = {}) {
  if (pi.sessionKind === 'worker') return;
  const { env = process.env, platform = process.platform, readConfig = loadConfig,
    createDataSource: makeSource = createDataSource, createSurface = createModeSurface,
    createQuotaPoller: makeQuotaPoller = createQuotaPoller } = options;
  const prompts = new EventEmitter();
  const shortcuts = new Set();
  let owner, lifecycle, generation = 0;
  let mods = createSessionMods(pi.events);
  let retiring = Promise.resolve();

  // Register owned custom entry renderers at extension load so resumed sessions
  // can render tui-modes:status / tui-modes:notice immediately; tool overrides stay opt-in.
  registerBuiltinRenderers({
    pi,
    cwd: pi.cwd ?? process.cwd(),
    env,
    platform,
    builtinToolRenderers: 'off',
    getPreset: () => owner?.surface?.rendererPreset ?? 'standard',
    getRevision: () => owner?.surface?.revision ?? 0,
    getThemePreset: () => owner?.surface?.themePreset ?? 'default',
    getModRenderers: query => owner?.surface?.getModRenderer?.(query) ?? null,
    onError: info => owner?.notify?.(info.message, 'warning'),
  });

  // Commands are catalogued at extension load. Bind their actual handlers to the
  // session's own store, never a mutable pointer shared across async saves.
  function dispatch(name, args, ctx) {
    const current = owner;
    if (!current || !eligible(ctx) || ctx.sessionManager.getSessionId() !== current.sessionId) return;
    const run = () => owner === current && current.handlers.get(name)?.(...args);
    const pending = current.command.then(run);
    current.command = pending.then(() => undefined, current.reportError);
    return pending;
  }
  registerTuiModeCommands({ pi: {
    registerCommand(name, command) {
      pi.registerCommand(name, { ...command, handler: (args, ctx) => dispatch(name, [args, ctx], ctx) });
    },
  } });

  function bindCommands(session, settings) {
    registerTuiModeCommands({ ...settings, pi: {
      registerCommand(name, command) { session.handlers.set(name, command.handler); },
      registerShortcut(key, shortcut) {
        session.handlers.set(key, shortcut.handler);
        if (shortcuts.has(key)) return;
        pi.registerShortcut(key, { ...shortcut, handler: ctx => dispatch(key, [ctx], ctx) });
        shortcuts.add(key);
      },
    } });
  }

  function stop() {
    generation++;
    owner = undefined;
    const previous = lifecycle;
    lifecycle = undefined;
    mods?.host.dispose();
    mods = undefined;
    if (previous) retiring = previous.dispose();
    return retiring;
  }

  async function start(_event, ctx) {
    if (!eligible(ctx)) return stop();
    if (lifecycle) stop();
    const epoch = ++generation;
    mods ??= createSessionMods(pi.events);
    const catalog = mods;
    const { registry, host } = catalog;
    const sessionId = ctx.sessionManager.getSessionId();
    const current = () => epoch === generation && ctx.sessionManager.getSessionId() === sessionId && eligible(ctx);
    const notify = (message, level = 'warning') => {
      if (current()) ctx.ui.notify?.(sanitizeText(message), level);
    };
    await retiring;
    if (!current()) return;
    const widgetSuppression = createWidgetSuppression({ ctx });
    let adoptedSuppression = false;
    const agentDir = options.agentDir ?? ctx.agentDir ?? (env.SENPI_CODING_AGENT_DIR ||
      env.OMO_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), '.omo', 'agent'));
    const cwd = ctx.cwd ?? pi.cwd ?? process.cwd();
    const stateStore = createSessionStateStore({ sessionId, stateDir: resolveStateDir({ agentDir, env }) });
    const session = { sessionId, handlers: new Map(), command: Promise.resolve(), notify,
      reportError: error => notify(errorReason(error), 'error') };
    catalog.attach(notify);
    const controller = new AbortController();
    const { signal } = controller;
    const live = createModeLifecycle({
      pi: { events: pi.events }, env, agentDir, warnings: notify,
      async reloadConfig() {
        const projectTrusted = await resolveProjectTrust({ ctx, agentDir, cwd });
        if (!current()) return;
        const [loaded, language, saved] = await Promise.all([
          readConfig({ agentDir, cwd, projectTrusted, ctx, signal }), locale(notify), stateStore.load(),
        ]);
        if (!current()) return;
        for (const warning of loaded.warnings ?? []) notify(warning);
        const config = loaded.config ?? loaded;
        await host.loadTrustedMods({ agentDir, config, signal });
        return { config, language, saved };
      },
      async mountSurface(_ctx, scope) {
        if (!current()) return;
        const { config, language, saved } = scope.config;
        const source = makeSource({ ctx, pi, cwd, agentDir, language, env, host: options.host });
        session.source = source;
        scope.addListener(() => source.dispose());
        const surface = createSurface({ ctx, pi: { events: pi.events, on: prompts.on.bind(prompts),
          off: prompts.off.bind(prompts) }, config, language, saved, registry, host, notify, scope, widgetSuppression });
        adoptedSuppression = true;
        session.surface = surface;
        scope.addWidget(() => surface.dispose());
        const quotaPoller = makeQuotaPoller({
          agentDir, env,
          onUpdate: next => { if (current()) surface.updateQuota?.(next); },
        });
        session.quotaPoller = quotaPoller;
        scope.addListener(() => quotaPoller.dispose());
        quotaPoller.start();
        const toolRenderers = registerBuiltinRenderers({
          pi, cwd, env, platform,
          builtinToolRenderers: config.builtinToolRenderers ?? 'off',
          includeEntries: false,
          getPreset: () => surface.rendererPreset,
          getRevision: () => surface.revision,
          getThemePreset: () => surface.themePreset,
          getModRenderers: query => surface.getModRenderer(query),
          onError: info => notify(info.message, 'warning'),
          onWarning: message => notify(message, 'warning'),
        });
        session.renderers = toolRenderers;
        scope.addListener(() => toolRenderers.dispose());
        for (const channel of [MOD_EVENT_CHANNELS.register, MOD_EVENT_CHANNELS.unregister]) {
          scope.on(pi.events, channel, () => { if (current()) surface.resolve(); });
        }
        await source.start();
        if (!current()) return;
        scope.addListener(source.onChange(snapshot => {
          if (current()) surface.update(snapshot);
        }));
        surface.update(source.snapshot());
        bindCommands(session, {
          registry, stateStore, notify, config: () => surface.config ?? config,
          resolveActive: () => surface.config?.preset,
          applyPreset: (preset, patch) => current() && surface.resolve(preset, patch?.overrides),
          togglePanel: enabled => current() && surface.resolve(undefined, { panel: { enabled } }),
          useDock: () => current() && surface.useDock,
          openOverlay: () => current() && surface.toggleOverlay(),
          onThemeCommand: (value, commandCtx) => current() && surface.setThemePreset(value, commandCtx),
          onRendererCommand: (value, commandCtx) => current() && surface.setRendererPreset(value, commandCtx),
        });
      },
    });
    lifecycle = {
      live,
      dispose() {
        controller.abort();
        return live.dispose();
      },
    };
    // A host read or imported mod need not cooperate with cancellation.
    const cancelled = Promise.withResolvers();
    signal.addEventListener('abort', cancelled.resolve, { once: true });
    const deadline = lifecycle.timer = setTimeout(() => {
      if (epoch === generation) { notify('TUI modes startup timed out; reload to retry.'); void stop(); }
    }, 10000);
    try {
      const result = await Promise.race([live.mount(ctx), cancelled.promise]);
      if (epoch !== generation) return;
      if (!result.mounted || !current()) return stop();
      owner = session;
      catalog.publish();
    } finally {
      if (!adoptedSuppression) widgetSuppression.dispose();
      clearTimeout(deadline);
      if (lifecycle?.live === live) lifecycle.timer = undefined;
      signal.removeEventListener('abort', cancelled.resolve);
    }
  }

  async function refresh(event, ctx) {
    if (owner && eligible(ctx) && ctx.sessionManager.getSessionId() === owner.sessionId) {
      if (event?.type === 'turn_end') owner.quotaPoller?.refreshIfStale?.();
      await owner.source.refresh();
    }
  }

  pi.on('session_start', start);
  pi.on('session_tree', start);
  pi.on('session_shutdown', stop);
  const tools = ['todo', 'todowrite'];
  pi.on('tool_result', (event, ctx) => {
    if (tools.includes(event.toolName)) return refresh(event, ctx);
  }, { tools });
  for (const name of ['turn_end', 'agent_end', 'session_compact']) pi.on(name, refresh);
  for (const name of ['ui_prompt_start', 'ui_prompt_end']) {
    pi.on(name, event => { prompts.emit(name, event); });
  }
  return {
    dispose: stop,
    get activeListeners() { return (lifecycle?.live.activeListeners ?? 0) + (mods?.host.activeListeners ?? 0); },
    get activeTimers() {
      return (lifecycle?.live.activeTimers ?? 0) + Number(Boolean(lifecycle?.timer)) +
        (owner?.renderers?.activeTimers?.() ?? 0);
    },
    get activeOverlays() { return owner?.surface.activeOverlays ?? 0; },
  };
}
