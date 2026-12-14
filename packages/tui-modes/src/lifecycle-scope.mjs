import { isPlainObject } from './slot-values.mjs';

const ANSI_ESCAPE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;

export const isRecord = value => isPlainObject(value);

export function sanitizeText(value) {
  const clean = String(value ?? '').replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

export function errorReason(error) {
  return error instanceof Error ? sanitizeText(error.message || error.name) : sanitizeText(error);
}

export function subscribeBus(bus, channel, handler) {
  const returned = bus.on(channel, handler);
  const off = typeof returned === 'function'
    ? () => { returned(); return true; }
    : typeof bus.off === 'function'
      ? () => { bus.off(channel, handler); return true; }
      : typeof bus.removeListener === 'function'
        ? () => { bus.removeListener(channel, handler); return true; }
        : () => false;
  return { channel, off };
}

function listenerDisposer(entry) {
  if (typeof entry === 'function') return () => { entry(); return true; };
  if (entry !== null && typeof entry === 'object') {
    if (typeof entry.off === 'function') return () => entry.off() !== false;
    if (typeof entry.dispose === 'function') return () => { entry.dispose(); return true; };
    if (typeof entry.remove === 'function') return () => { entry.remove(); return true; };
  }
  return null;
}

function timerDisposer(entry) {
  if (typeof entry === 'function') return () => { entry(); return true; };
  if (entry !== null && typeof entry === 'object') {
    if (typeof entry.clear === 'function') return () => { entry.clear(); return true; };
    if (typeof entry.dispose === 'function') return () => { entry.dispose(); return true; };
  }
  if (entry !== null && entry !== undefined) return () => { clearTimeout(entry); clearInterval(entry); return true; };
  return null;
}

function overlayDisposer(entry) {
  if (typeof entry === 'function') return () => { entry(); return true; };
  if (entry !== null && typeof entry === 'object') {
    if (typeof entry.hide === 'function') return () => { entry.hide(); return true; };
    if (typeof entry.dispose === 'function') return () => { entry.dispose(); return true; };
    if (typeof entry.close === 'function') return () => { entry.close(); return true; };
  }
  return null;
}

function widgetKeyOf(entry) {
  if (typeof entry === 'string' && entry.trim() !== '') return entry;
  if (entry !== null && typeof entry === 'object' && typeof entry.clear !== 'function'
    && typeof entry.dispose !== 'function' && typeof entry.key === 'string' && entry.key.trim() !== '') {
    return entry.key;
  }
  return null;
}

function widgetDisposer(entry, ctx, isWidgetOwnedElsewhere) {
  const key = widgetKeyOf(entry);
  if (key !== null) {
    return () => {
      if (!isWidgetOwnedElsewhere?.(key)) ctx?.ui?.setWidget?.(key, undefined);
      return true;
    };
  }
  if (typeof entry === 'function') return () => { entry(); return true; };
  if (entry !== null && typeof entry === 'object') {
    if (typeof entry.clear === 'function') return () => { entry.clear(); return true; };
    if (typeof entry.dispose === 'function') return () => { entry.dispose(); return true; };
  }
  return null;
}

const iterableItems = value => (Array.isArray(value) ? value : value instanceof Set ? [...value] : []);

export function createEpochScope({ ctx, isCurrent, onWarning, isWidgetOwnedElsewhere }) {
  const listeners = new Map();
  const timers = new Map();
  const overlays = new Map();
  const widgets = new Map();
  const disposedRefs = new WeakSet();
  const disposedPrimitives = new Set();
  let scopeDisposed = false;

  const isActive = () => !scopeDisposed && isCurrent();
  const isObjectLike = ref => ref !== null && (typeof ref === 'object' || typeof ref === 'function');
  const isDisposedRef = ref => (isObjectLike(ref) ? disposedRefs.has(ref) : disposedPrimitives.has(ref));
  const markDisposedRef = ref => {
    if (isObjectLike(ref)) disposedRefs.add(ref);
    else disposedPrimitives.add(ref);
  };
  const clearDisposedRef = ref => {
    if (isObjectLike(ref)) disposedRefs.delete(ref);
    else disposedPrimitives.delete(ref);
  };

  function runSafe(label, fn) {
    try {
      return { ok: fn() !== false, threw: false };
    } catch (error) {
      onWarning(`${label} failed: ${errorReason(error)}`);
      return { ok: false, threw: true };
    }
  }

  function register(map, ref, disposeFn, label, { keepOnFalse = false, fromAdopt = false } = {}) {
    if (disposeFn === null) return () => {};
    if (!isActive()) {
      if (!isDisposedRef(ref)) {
        const res = runSafe(label, disposeFn);
        if (res.ok) markDisposedRef(ref);
        else if (keepOnFalse) {
          if (!res.threw) onWarning(`${label} could not detach listener.`);
          if (!map.has(ref)) map.set(ref, { disposeFn });
        }
      }
      return () => {};
    }
    if (fromAdopt && map.has(ref)) return () => {};
    clearDisposedRef(ref);
    const record = { disposeFn };
    map.set(ref, record);
    return () => disposeEntry(map, ref, label, keepOnFalse, record);
  }

  function disposeEntry(map, ref, label, keepOnFalse, expectedRecord = null) {
    const record = map.get(ref);
    if (record === undefined) return;
    if (expectedRecord !== null && record !== expectedRecord) return;
    if (isDisposedRef(ref)) { map.delete(ref); return; }
    const res = runSafe(label, record.disposeFn);
    if (keepOnFalse && !res.ok) {
      if (!res.threw) onWarning(`${label} could not detach listener.`);
      return;
    }
    markDisposedRef(ref);
    map.delete(ref);
  }

  const addListener = (entry, fromAdopt = false) =>
    register(listeners, entry, listenerDisposer(entry), 'listener teardown', { keepOnFalse: true, fromAdopt });
  const addTimer = (entry, fromAdopt = false) =>
    register(timers, entry, timerDisposer(entry), 'timer teardown', { fromAdopt });
  const addOverlay = (entry, fromAdopt = false) =>
    register(overlays, entry, overlayDisposer(entry), 'overlay teardown', { fromAdopt });
  const addWidget = (entry, fromAdopt = false) =>
    register(widgets, widgetKeyOf(entry) ?? entry, widgetDisposer(entry, ctx, isWidgetOwnedElsewhere), 'widget teardown', {
      fromAdopt,
    });

  const hasWidget = key => typeof key === 'string' && isActive() && widgets.has(key);

  function on(bus, channel, handler) {
    if (!isActive() || typeof bus?.on !== 'function' || typeof handler !== 'function') return () => {};
    return addListener(subscribeBus(bus, channel, handler));
  }

  function trackedSetTimeout(fn, delayMs, ...args) {
    if (!isActive() || typeof fn !== 'function') return null;
    const handle = globalThis.setTimeout(() => {
      timers.delete(handle);
      if (isActive()) fn(...args);
    }, delayMs);
    addTimer(handle);
    return handle;
  }

  function trackedSetInterval(fn, delayMs, ...args) {
    if (!isActive() || typeof fn !== 'function') return null;
    const handle = globalThis.setInterval(() => {
      if (!isActive()) { clearInterval(handle); timers.delete(handle); return; }
      fn(...args);
    }, delayMs);
    addTimer(handle);
    return handle;
  }

  function adopt(surface) {
    if (surface === null || typeof surface !== 'object') return;
    for (const item of iterableItems(surface.listeners)) addListener(item, true);
    for (const item of iterableItems(surface.timers)) addTimer(item, true);
    for (const item of iterableItems(surface.overlays)) addOverlay(item, true);
    for (const item of iterableItems(surface.widgets)) addWidget(item, true);
  }

  function dispose() {
    scopeDisposed = true;
    for (const ref of [...listeners.keys()]) disposeEntry(listeners, ref, 'listener teardown', true);
    for (const ref of [...timers.keys()]) disposeEntry(timers, ref, 'timer teardown', false);
    for (const ref of [...overlays.keys()]) disposeEntry(overlays, ref, 'overlay teardown', false);
    for (const ref of [...widgets.keys()]) disposeEntry(widgets, ref, 'widget teardown', false);
  }

  return {
    addListener: entry => addListener(entry, false),
    on,
    addTimer: entry => addTimer(entry, false),
    addOverlay: entry => addOverlay(entry, false),
    addWidget: entry => addWidget(entry, false),
    adopt, dispose, hasWidget,
    setTimeout: trackedSetTimeout,
    setInterval: trackedSetInterval,
    get activeListeners() { return listeners.size; },
    get activeTimers() { return timers.size; },
    get activeOverlays() { return overlays.size; },
    get activeWidgets() { return widgets.size; },
  };
}
