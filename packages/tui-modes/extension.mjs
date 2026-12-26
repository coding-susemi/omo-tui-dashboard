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
import {
  DEFAULT_STARTUP_MAX_RETRIES,
  DEFAULT_STARTUP_RETRY_DELAYS_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  createStartupRunner,
  exhaustedStartupWarning,
  resolveStartupPolicy,
} from './src/startup-retry.mjs';
import { createWidgetSuppression } from './src/widget-suppression.mjs';

export {
  DEFAULT_STARTUP_MAX_RETRIES,
  DEFAULT_STARTUP_RETRY_DELAYS_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
};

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
  const startupPolicy = resolveStartupPolicy(options);
  const prompts = new EventEmitter();
  const shortcuts = new Set();
  let owner, generation = 0;
  let mods = createSessionMods(pi.events);
  let retiring = Promise.resolve();
  let startup;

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
    mods?.host.dispose();
    mods = undefined;
    const disposed = startup.cancel();
    retiring = retiring.then(() => disposed, () => disposed);
    return retiring;
  }

  async function prepareAttempt(ctx, { sessionId, catalog, notify }, { signal, isCurrent }) {
    await retiring;
    if (!isCurrent()) return null;
    const { registry, host } = catalog;
    const widgetSuppression = createWidgetSuppression({ ctx });
    let adoptedSuppression = false;
    try {
      const agentDir = options.agentDir ?? ctx.agentDir ?? (env.SENPI_CODING_AGENT_DIR ||
        env.OMO_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), '.omo', 'agent'));
      const cwd = ctx.cwd ?? pi.cwd ?? process.cwd();
      const stateStore = createSessionStateStore({ sessionId, stateDir: resolveStateDir({ agentDir, env }) });
      const attemptNotify = (message, level = 'warning') => {
        if (isCurrent()) notify(message, level);
      };
      const session = { sessionId, handlers: new Map(), command: Promise.resolve(), notify: attemptNotify,
        reportError: error => attemptNotify(errorReason(error), 'error') };
      catalog.attach(attemptNotify);
      const live = createModeLifecycle({
        pi: { events: pi.events }, env, agentDir,
        warnings: message => { if (owner === session) attemptNotify(message); },
        async reloadConfig() {
          const projectTrusted = await resolveProjectTrust({ ctx, agentDir, cwd });
          if (!isCurrent()) return;
          const [loaded, language, saved] = await Promise.all([
            readConfig({ agentDir, cwd, projectTrusted, ctx, signal }), locale(attemptNotify), stateStore.load(),
          ]);
          if (!isCurrent()) return;
          for (const warning of loaded.warnings ?? []) attemptNotify(warning);
          const config = loaded.config ?? loaded;
          await host.loadTrustedMods({ agentDir, config, signal });
          return { config, language, saved };
        },
        async mountSurface(_ctx, scope) {
          if (!isCurrent()) return;
          const { config, language, saved } = scope.config;
          const source = makeSource({ ctx, pi, cwd, agentDir, language, env, host: options.host });
          session.source = source;
          scope.addListener(() => source.dispose());
          const surface = createSurface({ ctx, pi: { events: pi.events, on: prompts.on.bind(prompts),
            off: prompts.off.bind(prompts) }, config, language, saved, registry, host, notify: attemptNotify, scope, widgetSuppression });
          adoptedSuppression = true;
          session.surface = surface;
          scope.addWidget(() => surface.dispose());
          const quotaPoller = makeQuotaPoller({
            agentDir, env,
            onUpdate: next => { if (isCurrent()) surface.updateQuota?.(next); },
          });
          session.quotaPoller = quotaPoller;
          scope.addListener(() => quotaPoller.dispose());
          const toolRenderers = registerBuiltinRenderers({
            pi, cwd, env, platform,
            builtinToolRenderers: config.builtinToolRenderers ?? 'off',
            includeEntries: false,
            getPreset: () => surface.rendererPreset,
            getRevision: () => surface.revision,
            getThemePreset: () => surface.themePreset,
            getModRenderers: query => surface.getModRenderer(query),
            onError: info => attemptNotify(info.message, 'warning'),
            onWarning: message => attemptNotify(message, 'warning'),
          });
          session.renderers = toolRenderers;
          scope.addListener(() => toolRenderers.dispose());
          for (const channel of [MOD_EVENT_CHANNELS.register, MOD_EVENT_CHANNELS.unregister]) {
            scope.on(pi.events, channel, () => { if (isCurrent()) surface.resolve(); });
          }
          await source.start();
          if (!isCurrent()) return;
          scope.addListener(source.onChange(snapshot => {
            if (isCurrent()) surface.update(snapshot);
          }));
          surface.update(source.snapshot());
          quotaPoller.start();
          bindCommands(session, {
            registry, stateStore, notify: attemptNotify, config: () => surface.config ?? config,
            resolveActive: () => surface.config?.preset,
            applyPreset: (preset, patch) => isCurrent() && surface.resolve(preset, patch?.overrides),
            togglePanel: enabled => isCurrent() && surface.resolve(undefined, { panel: { enabled } }),
            useDock: () => isCurrent() && surface.useDock,
            openOverlay: () => isCurrent() && surface.toggleOverlay(),
            onThemeCommand: (value, commandCtx) => isCurrent() && surface.setThemePreset(value, commandCtx),
            onRendererCommand: (value, commandCtx) => isCurrent() && surface.setRendererPreset(value, commandCtx),
          });
        },
      });
      return {
        live,
        mount: () => live.mount(ctx),
        dispose() {
          if (!adoptedSuppression) widgetSuppression.dispose();
          retiring = retiring.then(() => live.dispose(), () => live.dispose());
          return retiring;
        },
        afterAttempt() { if (!adoptedSuppression) widgetSuppression.dispose(); },
        onMounted() { owner = session; catalog.publish(); },
        onMountRollback() { if (owner === session) owner = undefined; },
      };
    } catch (error) {
      if (!adoptedSuppression) widgetSuppression.dispose();
      throw error;
    }
  }

  startup = createStartupRunner({
    policy: startupPolicy,
    executeAttempt: ({ context, signal, isCurrent }) => prepareAttempt(context.ctx, context, { signal, isCurrent }),
    onExhausted: async (outcome, context) => {
      try { context.notify(exhaustedStartupWarning(outcome, errorReason)); }
      finally { await stop(); }
    },
  });

  async function start(_event, ctx) {
    if (!eligible(ctx)) return stop();
    if (startup.hasActiveWork) stop();
    const epoch = ++generation;
    mods ??= createSessionMods(pi.events);
    const catalog = mods;
    const sessionId = ctx.sessionManager.getSessionId();
    const current = () => epoch === generation && ctx.sessionManager.getSessionId() === sessionId && eligible(ctx);
    const notify = (message, level = 'warning') => {
      if (current()) ctx.ui.notify?.(sanitizeText(message), level);
    };
    return startup.run({ isCurrent: current, context: { ctx, sessionId, catalog, notify }, attempt: 0 });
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
    get activeListeners() { return startup.activeListeners + (mods?.host.activeListeners ?? 0); },
    get activeTimers() {
      return startup.activeTimers + (owner?.renderers?.activeTimers?.() ?? 0);
    },
    get activeOverlays() { return owner?.surface.activeOverlays ?? 0; },
  };
}
