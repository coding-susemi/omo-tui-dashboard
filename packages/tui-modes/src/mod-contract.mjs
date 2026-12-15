import { defaultLoadModule, discoverTrustedMods } from './mod-discovery.mjs';
import { createModRegistry } from './registry.mjs';
import { isPlainObject } from './slot-values.mjs';

export const MOD_API_VERSION = 1;
export const MOD_EVENT_CHANNELS = Object.freeze({
  register: 'tui-modes:register', unregister: 'tui-modes:unregister', query: 'tui-modes:query', ready: 'tui-modes:ready',
});

const MOD_ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const HOOK_KEYS = new Set(['render', 'renderCall', 'renderResult', 'dispose']);
const RENDERER_SLOTS = new Set(['toolRenderer', 'entryRenderer', 'messageRenderer']);
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;

const defineOwn = (target, key, value) => Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
const isThenable = value => value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
const sanitizeText = value => {
  const clean = String(value ?? '').replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
};
const errorReason = error => (error instanceof Error ? sanitizeText(error.message || error.name) : sanitizeText(error));

function validateHookProperties(slotName, value, depth = 0) {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (HOOK_KEYS.has(key) && entry !== undefined && typeof entry !== 'function') return `slot "${slotName}.${key}" must be a function.`;
    if (depth === 0 && RENDERER_SLOTS.has(slotName) && isPlainObject(entry)) {
      const nested = validateHookProperties(`${slotName}.${key}`, entry, 1);
      if (nested !== null) return nested;
    }
  }
  return null;
}

export function validateModDescriptor(descriptor) {
  const probe = createModRegistry();
  const base = probe.registerMod(descriptor);
  const errors = base.ok ? [] : [...base.errors];
  const hooks = {};
  if (isPlainObject(descriptor) && descriptor.hooks !== undefined) {
    if (!isPlainObject(descriptor.hooks)) errors.push('hooks must be a plain object of functions.');
    else for (const key of Object.keys(descriptor.hooks)) {
      if (typeof descriptor.hooks[key] !== 'function') errors.push(`hook "${key}" must be a function.`);
      else defineOwn(hooks, key, descriptor.hooks[key]);
    }
  }
  if (isPlainObject(descriptor) && isPlainObject(descriptor.slots)) {
    for (const key of Object.keys(descriptor.slots)) {
      const problem = validateHookProperties(key, descriptor.slots[key]);
      if (problem !== null) errors.push(problem);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  const normalized = probe.listMods()[0];
  if (Object.keys(hooks).length > 0) normalized.hooks = hooks;
  return { ok: true, descriptor: normalized };
}

function wrapSlotHooks(value, wrapFn, seen = new WeakMap()) {
  if (typeof value === 'function') return wrapFn(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? [] : {};
  seen.set(value, copy);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) if (Object.hasOwn(value, i)) copy[i] = wrapSlotHooks(value[i], wrapFn, seen);
    copy.length = value.length;
  } else for (const key of Object.keys(value)) defineOwn(copy, key, wrapSlotHooks(value[key], wrapFn, seen));
  return copy;
}

export function createModHost({ registry = createModRegistry(), events, loadModule = defaultLoadModule, warnings } = {}) {
  const warningList = [];
  const activeMods = new Map();
  const quarantined = new Map();
  const subscriptions = [];
  let disposed = false;
  let answeringQuery = false;

  const isLiveRecord = record => !disposed && !record.retired && activeMods.get(record.id) === record;

  function recordWarning(message) {
    const clean = sanitizeText(message);
    warningList.push(clean);
    if (Array.isArray(warnings)) warnings.push(clean);
    else if (typeof warnings === 'function') {
      try { warnings(clean); } catch (error) { warningList.push(sanitizeText(`warning sink failed: ${errorReason(error)}`)); }
    }
    return clean;
  }

  function recordQuarantine(id, error) {
    const key = typeof id === 'string' && id.length > 0 ? sanitizeText(id) : 'unknown-mod';
    if (quarantined.has(key)) return false;
    quarantined.set(key, errorReason(error));
    recordWarning(`quarantined mod "${key}": ${quarantined.get(key)}`);
    return true;
  }

  function unregisterOwnedFromRegistry(record) {
    if (!record.inRegistry) return false;
    record.inRegistry = false;
    if (record.guardedDispose !== undefined && !registry.listMods().some(mod => mod.id === record.id && mod.dispose === record.guardedDispose)) return false;
    return registry.unregisterMod(record.id);
  }

  function disposeRecord(record, quarantineOnSyncError = true) {
    if (record.disposed || !(record.disposed = true) || typeof record.dispose !== 'function') return;
    try {
      const outcome = record.dispose();
      if (isThenable(outcome)) {
        outcome.then(undefined, error => {
          if (!disposed && !activeMods.has(record.id) && !quarantined.has(record.id)) recordWarning(`mod "${record.id}" disposer rejected: ${errorReason(error)}`);
        });
      }
    } catch (error) { if (quarantineOnSyncError) recordQuarantine(record.id, error); }
  }

  function retireAndDispose(record, quarantineOnSyncError = true) {
    record.retired = true;
    if (activeMods.get(record.id) === record) activeMods.delete(record.id);
    unregisterOwnedFromRegistry(record);
    disposeRecord(record, quarantineOnSyncError);
  }

  function quarantineRecord(record, error) {
    if (!isLiveRecord(record)) return false;
    const recorded = recordQuarantine(record.id, error);
    retireAndDispose(record, false);
    return recorded;
  }

  function quarantineMod(id, error) {
    if (disposed) return false;
    const key = typeof id === 'string' && id.length > 0 ? sanitizeText(id) : 'unknown-mod';
    const record = activeMods.get(key);
    return record !== undefined ? quarantineRecord(record, error) : recordQuarantine(key, error);
  }

  function wrapHook(record, fn) {
    return function guardedModHook(...args) {
      if (!isLiveRecord(record) || quarantined.has(record.id)) return undefined;
      try {
        const result = fn.apply(this, args);
        return isThenable(result)
          ? result.then(value => value, error => { if (isLiveRecord(record)) quarantineRecord(record, error); return undefined; })
          : result;
      } catch (error) { if (isLiveRecord(record)) quarantineRecord(record, error); return undefined; }
    };
  }

  const registerMod = descriptor => registerOwned(descriptor);

  function registerOwned(descriptor, source) {
    if (disposed) return { ok: false, errors: ['mod host is disposed.'] };
    const checked = validateModDescriptor(descriptor);
    if (!checked.ok) { recordWarning(`rejected mod: ${checked.errors.join(' ')}`); return checked; }
    const mod = checked.descriptor;
    if (quarantined.has(mod.id)) return { ok: false, errors: [`mod "${mod.id}" is quarantined.`] };
    const record = { id: mod.id, source, dispose: mod.dispose, disposed: false, retired: false, inRegistry: false, guardedDispose: undefined };
    if (typeof mod.dispose === 'function') record.guardedDispose = () => disposeRecord(record);
    const result = registry.registerMod({
      id: mod.id, apiVersion: MOD_API_VERSION, priority: mod.priority,
      slots: wrapSlotHooks(mod.slots, fn => wrapHook(record, fn)),
      ...(record.guardedDispose !== undefined ? { dispose: record.guardedDispose } : {}),
    });
    if (!result.ok) { recordWarning(`rejected mod "${mod.id}": ${result.errors.join(' ')}`); return result; }
    record.inRegistry = true;
    activeMods.set(mod.id, record);
    return { ok: true, id: mod.id };
  }

  function unregisterMod(id) {
    if (disposed || typeof id !== 'string') return false;
    const record = activeMods.get(id);
    if (record === undefined) return false;
    retireAndDispose(record, true);
    return true;
  }

  const snapshot = requestId => ({
    apiVersion: MOD_API_VERSION,
    mods: registry.listMods().map(mod => ({ id: mod.id, apiVersion: mod.apiVersion, priority: mod.priority, slots: Object.keys(mod.slots) })),
    quarantined: [...quarantined.keys()],
    ...(typeof requestId === 'string' && requestId.length > 0 ? { requestId } : {}),
  });

  function emitReady(requestId) {
    const state = snapshot(requestId);
    if (!disposed && typeof events?.emit === 'function') events.emit(MOD_EVENT_CHANNELS.ready, state);
    return state;
  }

  function invokeReply(payload, value) {
    if (!isPlainObject(payload) || typeof payload.reply !== 'function') return;
    try { payload.reply(value); } catch (error) { recordWarning(`event reply callback failed: ${errorReason(error)}`); }
  }

  function subscribe(channel, handler) {
    const returned = events.on(channel, handler);
    const off = typeof returned === 'function' ? () => { returned(); return true; }
      : typeof events.off === 'function' ? () => { events.off(channel, handler); return true; }
      : typeof events.removeListener === 'function' ? () => { events.removeListener(channel, handler); return true; }
      : () => false;
    subscriptions.push({ channel, off });
  }

  if (typeof events?.on === 'function') {
    subscribe(MOD_EVENT_CHANNELS.register, payload => {
      if (!disposed) invokeReply(payload, registerMod(isPlainObject(payload) && payload.mod !== undefined && payload.id === undefined ? payload.mod : payload));
    });
    subscribe(MOD_EVENT_CHANNELS.unregister, payload => {
      if (disposed) return;
      const id = typeof payload === 'string' ? payload : (isPlainObject(payload) ? payload.id : undefined);
      if (typeof id !== 'string' || !MOD_ID_PATTERN.test(id)) { recordWarning('ignored invalid tui-modes:unregister payload.'); invokeReply(payload, { ok: false, id: null }); return; }
      invokeReply(payload, { ok: unregisterMod(id), id });
    });
    subscribe(MOD_EVENT_CHANNELS.query, payload => {
      if (disposed || answeringQuery) return;
      answeringQuery = true;
      try {
        const state = snapshot(isPlainObject(payload) ? payload.requestId : undefined);
        invokeReply(payload, state);
        if (typeof events.emit === 'function') events.emit(MOD_EVENT_CHANNELS.ready, state);
      } finally { answeringQuery = false; }
    });
  }

  const discoveryOps = {
    rejectedByPath: new Map(),
    apiVersion: MOD_API_VERSION, idPattern: MOD_ID_PATTERN, loadModule, validateDescriptor: validateModDescriptor,
    registerMod: registerOwned, unregisterMod, activeSource: id => activeMods.get(id)?.source,
    recordWarning, errorReason, isDisposed: () => disposed, isQuarantined: id => quarantined.has(id),
    hasActiveMod: id => activeMods.has(id), getWarningCount: () => warningList.length, sliceWarnings: start => warningList.slice(start),
    onLoadError: (stem, error) => (disposed || activeMods.has(stem) ? false : recordQuarantine(stem, error)),
    disposeAborted: (stem, candidate) => {
      if (isPlainObject(candidate) && typeof candidate.dispose === 'function') {
        disposeRecord({ id: stem, dispose: candidate.dispose, disposed: false, retired: true, inRegistry: false }, false);
      }
    },
  };

  function detachListeners() {
    const remaining = [];
    for (const sub of subscriptions.splice(0, subscriptions.length)) {
      try {
        if (sub.off() === false) { remaining.push(sub); recordWarning(`failed to detach listener for "${sub.channel}": event bus has no unsubscribe method.`); }
      } catch (error) { remaining.push(sub); recordWarning(`failed to detach listener for "${sub.channel}": ${errorReason(error)}`); }
    }
    subscriptions.push(...remaining);
  }

  function dispose() {
    const wasDisposed = disposed;
    disposed = true;
    detachListeners();
    if (wasDisposed) return;
    discoveryOps.rejectedByPath.clear();
    for (const record of [...activeMods.values()]) retireAndDispose(record, true);
  }

  return {
    registerMod, unregisterMod, emitReady, quarantineMod, dispose,
    loadTrustedMods: (options = {}) => discoverTrustedMods(discoveryOps, options),
    isQuarantined: id => quarantined.has(id), getWarnings: () => [...warningList],
    getQuarantined: () => [...quarantined.entries()].map(([id, reason]) => ({ id, reason })),
    get activeListeners() { return subscriptions.length; }, get disposed() { return disposed; },
  };
}
