import { DEFAULT_CONFIG, RESERVED_SHORTCUTS } from './config.mjs';
import { DEFAULT_PRESET, PRESET_NAMES } from './presets.mjs';
import { TOOL_RENDER_PRESETS } from './renderers.mjs';
import { createSessionStateStore, resolveStateDir } from './session-state.mjs';
import { isKnownThemePreset } from './theme-presets.mjs';

export { createSessionStateStore, resolveStateDir, sessionStatePath } from './session-state.mjs';

const STATE_VERSION = 1;
const RENDERER_PRESET_SET = new Set(['off', ...TOOL_RENDER_PRESETS]);
const USAGE = 'Usage: /tui-mode <list|current|set <preset>|next|prev|reload|panel on|off|renderer <preset>|theme <preset>>';
const EMPTY_STATE = Object.freeze({ version: STATE_VERSION, preset: null, panelEnabled: null, renderer: null, theme: null });

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function normalizeShortcut(value) {
  if (typeof value !== 'string') return '';
  const parts = value.trim().toLowerCase().split('+').map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  return [...parts.slice(0, -1).sort(), parts[parts.length - 1]].join('+');
}

const RESERVED = new Set(RESERVED_SHORTCUTS.map(normalizeShortcut));

function normalizeState(raw) {
  const state = { ...EMPTY_STATE };
  if (!isPlainObject(raw)) return state;
  if (typeof raw.preset === 'string' && PRESET_NAMES.includes(raw.preset)) state.preset = raw.preset;
  if (typeof raw.panelEnabled === 'boolean') state.panelEnabled = raw.panelEnabled;
  if (typeof raw.renderer === 'string' && RENDERER_PRESET_SET.has(raw.renderer)) state.renderer = raw.renderer;
  if (typeof raw.theme === 'string' && isKnownThemePreset(raw.theme)) state.theme = raw.theme;
  return state;
}

const isPreset = name => typeof name === 'string' && PRESET_NAMES.includes(name);
const errorMessage = error => (error instanceof Error ? error.message : String(error));
const isFailure = outcome => outcome === false || (isPlainObject(outcome) && outcome.ok === false);

export function registerTuiModeCommands(options = {}) {
  const {
    pi, registry, config, stateStore, resolveActive, applyPreset, togglePanel, openOverlay, useDock,
    onRendererCommand, onThemeCommand, notify,
  } = options ?? {};
  if (typeof pi?.registerCommand !== 'function') throw new TypeError('pi.registerCommand is required');
  const warnings = [];
  const fallbackStores = new Map();
  const readConfig = () => (typeof config === 'function' ? config() : config) ?? DEFAULT_CONFIG;

  const emit = (ctx, message, level = 'info') => {
    if (typeof notify === 'function') notify(message, level); else ctx?.ui?.notify?.(message, level);
  };
  const warn = (ctx, message) => { warnings.push(message); emit(ctx, message, 'warning'); };
  const fail = (ctx, message) => { emit(ctx, message, 'warning'); return { ok: false, error: message, usage: USAGE }; };

  const storeFor = ctx => {
    if (stateStore !== undefined && stateStore !== null) return stateStore;
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionId ?? pi.sessionId ?? 'default';
    if (!fallbackStores.has(sessionId)) {
      fallbackStores.set(sessionId, createSessionStateStore({ stateDir: resolveStateDir({ env: process.env }), sessionId }));
    }
    return fallbackStores.get(sessionId);
  };
  const loadState = async ctx => {
    const store = storeFor(ctx);
    return normalizeState(typeof store?.load === 'function' ? await store.load() : store?.state);
  };
  const saveState = async (ctx, state) => { const store = storeFor(ctx); if (typeof store?.save === 'function') await store.save(state); };
  const applyOptions = state => (typeof state.panelEnabled === 'boolean' ? { overrides: { panel: { enabled: state.panelEnabled } } } : undefined);

  const activePreset = async (ctx, knownState) => {
    const resolved = typeof resolveActive === 'function' ? await resolveActive(ctx) : undefined;
    if (isPreset(resolved)) return resolved;
    if (isPlainObject(resolved)) {
      if (isPreset(resolved.preset)) return resolved.preset;
      if (isPreset(resolved.name)) return resolved.name;
    }
    const state = knownState ?? (await loadState(ctx));
    if (isPreset(state.preset)) return state.preset;
    const cfg = readConfig();
    if (isPreset(cfg?.preset)) return cfg.preset;
    return DEFAULT_PRESET;
  };

  const panelEnabledFor = (active, state) => {
    if (typeof state.panelEnabled === 'boolean') return state.panelEnabled;
    if (readConfig()?.panel?.enabled === true) return true;
    return active === 'side-panel';
  };

  async function applyPanel(enabled, ctx, state) {
    if (typeof togglePanel === 'function') {
      if (isFailure(await togglePanel(enabled, ctx))) return fail(ctx, `Panel ${enabled ? 'on' : 'off'} was rejected.`);
    } else if (typeof applyPreset === 'function') {
      const active = await activePreset(ctx, state);
      if (isFailure(await applyPreset(active, { overrides: { panel: { enabled } } }))) {
        return fail(ctx, `Panel ${enabled ? 'on' : 'off'} was rejected.`);
      }
    } else {
      return fail(ctx, 'Panel toggling is unavailable.');
    }
    await saveState(ctx, { ...state, panelEnabled: enabled });
    emit(ctx, `TUI panel: ${enabled ? 'on' : 'off'}`, 'info');
    return { ok: true, command: 'panel', panelEnabled: enabled };
  }

  async function runTuiMode(args, ctx) {
    const text = typeof args === 'string' ? args.trim() : args == null ? '' : String(args).trim();
    const parts = text === '' ? [] : text.split(/\s+/);
    const command = parts[0]?.toLowerCase() ?? '';
    const state = await loadState(ctx);
    if (command === 'list' || command === 'current') {
      if (parts.length !== 1) return fail(ctx, USAGE);
      const active = await activePreset(ctx, state);
      if (command === 'list') {
        const mods = typeof registry?.listMods === 'function' ? registry.listMods().map(mod => mod.id) : [];
        emit(ctx, `TUI modes: ${PRESET_NAMES.join(', ')}${mods.length > 0 ? ` | mods: ${mods.join(', ')}` : ''}`, 'info');
        return { ok: true, command: 'list', preset: active, presets: [...PRESET_NAMES], mods };
      }
      const panelEnabled = panelEnabledFor(active, state);
      emit(ctx, `TUI mode: ${active}`, 'info');
      return { ok: true, command: 'current', preset: active, panelEnabled, renderer: state.renderer, theme: state.theme };
    }
    const switchTo = async (commandName, target) => {
      if (isFailure(await applyPreset(target, applyOptions(state)))) {
        return fail(ctx, `Applying TUI mode "${target}" was rejected.`);
      }
      await saveState(ctx, { ...state, preset: target });
      emit(ctx, `TUI mode: ${target}`, 'info');
      return { ok: true, command: commandName, preset: target };
    };
    if (command === 'set') {
      const target = parts.length === 2 ? parts[1].toLowerCase() : null;
      return isPreset(target) ? switchTo('set', target) : fail(ctx, `Unknown TUI mode preset. ${USAGE}`);
    }
    if (command === 'next' || command === 'prev') {
      if (parts.length !== 1) return fail(ctx, USAGE);
      const active = await activePreset(ctx, state);
      const base = Math.max(0, PRESET_NAMES.indexOf(active));
      const step = command === 'next' ? 1 : -1;
      return switchTo(command, PRESET_NAMES[(base + step + PRESET_NAMES.length) % PRESET_NAMES.length]);
    }
    if (command === 'reload') {
      if (parts.length !== 1) return fail(ctx, USAGE);
      const active = await activePreset(ctx, state);
      if (isFailure(await applyPreset(active, applyOptions(state)))) {
        return fail(ctx, `Reloading TUI mode "${active}" was rejected.`);
      }
      emit(ctx, `TUI modes reloaded: ${active}`, 'info');
      return { ok: true, command: 'reload', preset: active };
    }
    if (command === 'panel') {
      const mode = parts.length === 2 ? parts[1].toLowerCase() : '';
      return mode === 'on' || mode === 'off'
        ? applyPanel(mode === 'on', ctx, state)
        : fail(ctx, `Panel expects on or off. ${USAGE}`);
    }
    if (command === 'renderer' || command === 'theme') {
      const value = parts.length === 2 ? parts[1].toLowerCase() : '';
      const valid = command === 'theme' ? isKnownThemePreset(value) : RENDERER_PRESET_SET.has(value);
      if (!valid) return fail(ctx, `Invalid ${command} preset. ${USAGE}`);
      const handler = command === 'renderer' ? onRendererCommand : onThemeCommand;
      if (typeof handler === 'function' && isFailure(await handler(value, ctx))) {
        return fail(ctx, `${command} "${value}" was rejected.`);
      }
      await saveState(ctx, { ...state, [command]: value });
      emit(ctx, `TUI ${command}: ${value}`, 'info');
      return { ok: true, command, [command]: value };
    }
    return fail(ctx, `Unknown /tui-mode command. ${USAGE}`);
  }

  const guard = (label, run) => async (args, ctx) => {
    try {
      return await run(args, ctx);
    } catch (error) {
      const message = errorMessage(error);
      emit(ctx, `${label} failed: ${message}`, 'error');
      return { ok: false, error: message, usage: USAGE };
    }
  };
  const handleTuiMode = guard('TUI mode command', (args, ctx) => runTuiMode(args, ctx));
  const handleDashboard = guard('Dashboard command', async (args, ctx) => {
    const text = typeof args === 'string' ? args.trim() : args == null ? '' : String(args).trim();
    if (text !== '') return runTuiMode(`set ${text}`, ctx);
    if (useDock?.()) return togglePanelShortcut(undefined, ctx);
    let overlay = true;
    if (typeof openOverlay === 'function') {
      const result = await openOverlay(ctx);
      if (isFailure(result)) return fail(ctx, 'Opening the dashboard overlay was rejected.');
      // Legacy open-only callbacks may return true or nothing.
      if (result?.ok === true && result.overlay === false) overlay = false;
    } else if (typeof applyPreset === 'function') {
      const state = await loadState(ctx);
      if (isFailure(await applyPreset('overlay', applyOptions(state)))) {
        return fail(ctx, 'Opening the dashboard overlay was rejected.');
      }
      await saveState(ctx, { ...state, preset: 'overlay' });
    } else {
      return fail(ctx, 'Dashboard overlay is unavailable.');
    }
    emit(ctx, overlay ? 'Dashboard overlay opened.' : 'Dashboard overlay closed.', 'info');
    return { ok: true, command: 'overlay', overlay };
  });
  const togglePanelShortcut = guard('Panel toggle', async (_args, ctx) => {
    const state = await loadState(ctx);
    const active = await activePreset(ctx, state);
    return applyPanel(!panelEnabledFor(active, state), ctx, state);
  });

  pi.registerCommand('tui-mode', { description: 'Manage TUI mode presets, panel, renderer, and theme.', handler: handleTuiMode });
  pi.registerCommand('dashboard', { description: 'Toggle the dashboard or set a TUI mode preset.', handler: handleDashboard });

  const shortcuts = [];
  const bindings = isPlainObject(readConfig().keybindings) ? readConfig().keybindings : DEFAULT_CONFIG.keybindings;
  const entries = [
    { action: 'cycle', shortcut: bindings.cycle ?? DEFAULT_CONFIG.keybindings.cycle, description: 'Cycle TUI mode preset', handler: ctx => handleTuiMode('next', ctx) },
    { action: 'overlay', shortcut: bindings.overlay ?? DEFAULT_CONFIG.keybindings.overlay, description: 'Toggle dashboard', handler: ctx => handleDashboard('', ctx) },
    { action: 'panel', shortcut: bindings.panel ?? DEFAULT_CONFIG.keybindings.panel, description: 'Toggle TUI side panel', handler: ctx => togglePanelShortcut(undefined, ctx) },
  ];
  const seen = new Set();
  for (const entry of entries) {
    const normalized = normalizeShortcut(entry.shortcut);
    const skip = (reason, message) => { warn(undefined, message); shortcuts.push({ action: entry.action, shortcut: entry.shortcut ?? null, registered: false, reason }); };
    if (normalized === '') { skip('empty', `tui-modes: shortcut for ${entry.action} is empty; skipped.`); continue; }
    if (RESERVED.has(normalized)) { skip('reserved', `tui-modes: shortcut "${entry.shortcut}" for ${entry.action} is reserved; skipped.`); continue; }
    if (seen.has(normalized)) { skip('duplicate', `tui-modes: shortcut "${entry.shortcut}" for ${entry.action} duplicates another binding; skipped.`); continue; }
    if (typeof pi.registerShortcut !== 'function') { shortcuts.push({ action: entry.action, shortcut: entry.shortcut, registered: false, reason: 'unsupported' }); continue; }
    try {
      pi.registerShortcut(entry.shortcut, { description: entry.description, handler: entry.handler });
      seen.add(normalized);
      shortcuts.push({ action: entry.action, shortcut: entry.shortcut, registered: true });
    } catch (error) {
      skip('rejected', `tui-modes: shortcut "${entry.shortcut}" for ${entry.action} was rejected: ${errorMessage(error)}`);
    }
  }
  return { commands: ['tui-mode', 'dashboard'], shortcuts, warnings };
}
