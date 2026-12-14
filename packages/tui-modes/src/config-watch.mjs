import { readFile as readFileDefault } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { errorReason, isRecord, sanitizeText, subscribeBus } from './lifecycle-scope.mjs';

export const CONFIG_WATCH_CHANNELS = Object.freeze({
  register: 'config-watch:register',
  unregister: 'config-watch:unregister',
  ready: 'config-watch:ready',
  changed: 'config-watch:changed',
  reloaded: 'config-watch:reloaded',
  rejected: 'config-watch:rejected',
});

export const DEFAULT_WATCH_REGISTRATION_ID = 'tui-modes';
const MOD_FILTER_GLOBS = Object.freeze(['*.mjs']);

function resolveAgentDir({ env = process.env, agentDir } = {}) {
  if (typeof agentDir === 'string' && agentDir.trim() !== '') return resolve(agentDir.trim());
  const fromEnv = [env?.SENPI_CODING_AGENT_DIR, env?.OMO_CODING_AGENT_DIR, env?.PI_CODING_AGENT_DIR]
    .find(value => typeof value === 'string' && value.trim() !== '');
  return resolve(fromEnv ?? join(homedir(), '.omo', 'agent'));
}

function normalizeForCompare(targetPath) {
  const absolute = resolve(targetPath);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function sanitizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string').map(sanitizeText).filter(item => item.length > 0);
}

const isEnoent = error => error instanceof Error && 'code' in error && error.code === 'ENOENT';

export function createConfigWatchBridge({
  events, configPath, modsDir, env = process.env, agentDir, readFile = readFileDefault,
  registrationId, displayName, onWarning, isDisposed,
}) {
  const subscriptions = [];
  const watchId = typeof registrationId === 'string' && registrationId.trim() !== ''
    ? sanitizeText(registrationId.trim())
    : DEFAULT_WATCH_REGISTRATION_ID;
  const watchDisplayName = typeof displayName === 'string' && displayName.trim() !== ''
    ? sanitizeText(displayName.trim())
    : 'TUI Modes';
  const resolvedAgentDir = resolveAgentDir({ env, agentDir });
  const resolveTargetPath = (raw, fallback, label) => {
    if (raw === undefined) return fallback;
    if (raw === null) return null;
    if (typeof raw === 'string' && raw.trim() !== '') return resolve(raw.trim());
    onWarning(`ignored invalid ${label}; using default.`);
    return fallback;
  };
  const resolvedConfigPath = resolveTargetPath(configPath, join(resolvedAgentDir, 'tui-modes.json'), 'configPath');
  const resolvedModsDir = resolveTargetPath(modsDir, join(resolvedAgentDir, 'tui-mods'), 'modsDir');
  const normalizedConfigPath = resolvedConfigPath === null ? null : normalizeForCompare(resolvedConfigPath);

  let registered = false;
  let registering = false;
  const state = { registrationId: watchId, ready: false, registered: false, lastEvent: null, rejectedErrors: [] };

  async function validateWatchedPaths(changedPaths) {
    if (resolvedConfigPath === null) return { ok: true };
    if (Array.isArray(changedPaths)) {
      if (changedPaths.length === 0) return { ok: true };
      const matchesConfig = changedPaths.some(
        entry => typeof entry === 'string' && entry.trim() !== '' && normalizeForCompare(entry.trim()) === normalizedConfigPath,
      );
      if (!matchesConfig) return { ok: true };
    }
    let text;
    try {
      text = await readFile(resolvedConfigPath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return { ok: true };
      return { ok: false, errors: [`Could not read tui-modes.json: ${errorReason(error)}`] };
    }
    let parsed;
    try {
      parsed = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error instanceof SyntaxError) {
        return { ok: false, errors: [`Invalid JSON in tui-modes.json: ${sanitizeText(error.message)}`] };
      }
      return { ok: false, errors: [`Invalid tui-modes.json: ${errorReason(error)}`] };
    }
    if (!isRecord(parsed)) return { ok: false, errors: ['tui-modes.json must contain a JSON object.'] };
    return { ok: true };
  }

  const registrationPayload = (() => {
    const targets = [];
    if (resolvedConfigPath !== null) targets.push(Object.freeze({ path: resolvedConfigPath, kind: 'file' }));
    if (resolvedModsDir !== null) targets.push(Object.freeze({ path: resolvedModsDir, kind: 'dir', filterGlobs: MOD_FILTER_GLOBS }));
    return Object.freeze({
      id: watchId,
      displayName: watchDisplayName,
      targets: Object.freeze(targets),
      validate: validateWatchedPaths,
    });
  })();

  function emitBus(channel, payload) {
    if (typeof events?.emit !== 'function') return false;
    try {
      events.emit(channel, payload);
      return true;
    } catch (error) {
      onWarning(`failed to emit ${channel}: ${errorReason(error)}`);
      return false;
    }
  }

  function register() {
    if (isDisposed() || registering) return false;
    if (registrationPayload.targets.length === 0) return false;
    registering = true;
    try {
      const sent = emitBus(CONFIG_WATCH_CHANNELS.register, registrationPayload);
      if (sent) { registered = true; state.registered = true; }
      return sent;
    } finally {
      registering = false;
    }
  }

  function unregister() {
    if (!registered) return false;
    registered = false;
    state.registered = false;
    return emitBus(CONFIG_WATCH_CHANNELS.unregister, { id: watchId });
  }

  function handleWatchEvent(type, payload) {
    if (isDisposed()) return;
    if (!isRecord(payload) || typeof payload.registrationId !== 'string') {
      onWarning(`ignored malformed config-watch:${type} payload.`);
      return;
    }
    if (payload.registrationId !== watchId) return;
    const paths = sanitizeStringList(payload.paths);
    if (type === 'changed') {
      state.lastEvent = { type, registrationId: watchId, paths, deferred: payload.deferred === true };
      return;
    }
    if (type === 'reloaded') {
      state.lastEvent = { type, registrationId: watchId, paths };
      return;
    }
    const errors = sanitizeStringList(payload.errors);
    const normalizedErrors = errors.length > 0 ? errors : ['configuration rejected'];
    state.lastEvent = { type: 'rejected', registrationId: watchId, paths, errors: normalizedErrors };
    state.rejectedErrors = [...normalizedErrors];
    onWarning(`config-watch rejected "${watchId}": ${normalizedErrors.join('; ')}`);
  }

  if (typeof events?.on === 'function') {
    subscriptions.push(subscribeBus(events, CONFIG_WATCH_CHANNELS.ready, payload => {
      if (isDisposed()) return;
      if (payload === undefined) { state.ready = true; register(); return; }
      if (!isRecord(payload) || (payload.enabled !== undefined && typeof payload.enabled !== 'boolean')) {
        onWarning('ignored malformed config-watch:ready payload.');
        return;
      }
      state.ready = payload.enabled !== false;
      if (state.ready) register();
    }));
    subscriptions.push(subscribeBus(events, CONFIG_WATCH_CHANNELS.changed, payload => handleWatchEvent('changed', payload)));
    subscriptions.push(subscribeBus(events, CONFIG_WATCH_CHANNELS.reloaded, payload => handleWatchEvent('reloaded', payload)));
    subscriptions.push(subscribeBus(events, CONFIG_WATCH_CHANNELS.rejected, payload => handleWatchEvent('rejected', payload)));
  }

  function detach() {
    const remaining = [];
    for (const sub of subscriptions.splice(0, subscriptions.length)) {
      try {
        if (sub.off() === false) {
          remaining.push(sub);
          onWarning(`failed to detach listener for "${sub.channel}": event bus has no unsubscribe method.`);
        }
      } catch (error) {
        remaining.push(sub);
        onWarning(`failed to detach listener for "${sub.channel}": ${errorReason(error)}`);
      }
    }
    subscriptions.push(...remaining);
  }

  register();

  return {
    register,
    unregister,
    detach,
    getState: () => structuredClone(state),
    get registrationId() { return watchId; },
    get activeListeners() { return subscriptions.length; },
  };
}
