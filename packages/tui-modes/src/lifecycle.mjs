import { CONFIG_WATCH_CHANNELS, DEFAULT_WATCH_REGISTRATION_ID, createConfigWatchBridge } from './config-watch.mjs';
import { createEpochScope, errorReason, sanitizeText } from './lifecycle-scope.mjs';

export { CONFIG_WATCH_CHANNELS, DEFAULT_WATCH_REGISTRATION_ID };

export function createModeLifecycle(options = {}) {
  const {
    pi, configPath, modsDir, reloadConfig, mountSurface, teardownSurface,
    warnings, env = process.env, readFile, registrationId, displayName, agentDir,
  } = options ?? {};

  const warningList = [];
  const liveScopes = new Set();
  let generation = 0;
  let disposed = false;
  let activeEpoch = null;
  let inFlightEpoch = null;
  let pendingTeardown = Promise.resolve();
  let shutdownSubscription = null;

  function recordWarning(message) {
    const clean = sanitizeText(message);
    warningList.push(clean);
    if (Array.isArray(warnings)) warnings.push(clean);
    else if (typeof warnings === 'function') {
      try { warnings(clean); }
      catch (error) {
        warningList.push(sanitizeText(`warning sink failed: ${errorReason(error)}`));
      }
    }
    return clean;
  }

  const watch = createConfigWatchBridge({
    events: pi?.events, configPath, modsDir, env, agentDir, readFile,
    registrationId, displayName, onWarning: recordWarning, isDisposed: () => disposed,
  });

  if (typeof pi?.on === 'function') {
    const shutdownHandler = () => dispose();
    const returned = pi.on('session_shutdown', shutdownHandler);
    if (typeof returned === 'function') shutdownSubscription = { off: () => { returned(); return true; } };
    else if (typeof pi.off === 'function') shutdownSubscription = { off: () => { pi.off('session_shutdown', shutdownHandler); return true; } };
    else if (typeof pi.removeListener === 'function') shutdownSubscription = { off: () => { pi.removeListener('session_shutdown', shutdownHandler); return true; } };
  }

  async function runSurfaceTeardown(surface, ctx) {
    if (surface === undefined || surface === null) return;
    try {
      if (typeof teardownSurface === 'function') await teardownSurface(surface, ctx);
      else if (typeof surface === 'function') await surface(ctx);
      else if (typeof surface === 'object') {
        if (typeof surface.dispose === 'function') await surface.dispose(ctx);
        else if (typeof surface.teardown === 'function') await surface.teardown(ctx);
      }
    } catch (error) {
      recordWarning(`teardownSurface failed: ${errorReason(error)}`);
    }
  }

  function retireEpochRecord(record) {
    if (record === null || record.retired) return Promise.resolve();
    record.retired = true;
    record.controller.abort();
    record.scope.dispose();
    if (record.scope.activeListeners === 0) liveScopes.delete(record.scope);
    if (record.surface === undefined || record.surface === null || record.teardownStarted) return Promise.resolve();
    record.teardownStarted = true;
    const targetSurface = record.surface;
    record.surface = undefined;
    pendingTeardown = pendingTeardown.then(() => runSurfaceTeardown(targetSurface, record.ctx));
    return pendingTeardown;
  }

  function retireCurrentWork() {
    const priorActive = activeEpoch;
    const priorInFlight = inFlightEpoch;
    activeEpoch = null;
    inFlightEpoch = null;
    retireEpochRecord(priorInFlight);
    retireEpochRecord(priorActive);
    return pendingTeardown;
  }

  function abortEpoch(record, result) {
    retireEpochRecord(record);
    if (inFlightEpoch === record) inFlightEpoch = null;
    return result;
  }

  function createEpochRecord(epoch, ctx) {
    const controller = new AbortController();
    const record = { epoch, ctx, controller, retired: false, teardownStarted: false, surface: undefined, scope: null };
    const isCurrent = () => !disposed && !record.retired && generation === epoch;
    const isWidgetOwnedElsewhere = key => {
      for (const scope of liveScopes) {
        if (scope !== record.scope && scope.hasWidget(key)) return true;
      }
      return false;
    };
    record.scope = createEpochScope({ ctx, isCurrent, onWarning: recordWarning, isWidgetOwnedElsewhere });
    record.isCurrent = isCurrent;
    liveScopes.add(record.scope);
    return record;
  }

  async function mount(ctx) {
    if (disposed) return { mounted: false, disposed: true, generation };
    const epoch = ++generation;
    const priorTeardown = retireCurrentWork();
    const record = createEpochRecord(epoch, ctx);
    inFlightEpoch = record;

    await priorTeardown;
    if (!record.isCurrent()) return abortEpoch(record, { mounted: false, stale: true, generation });

    let config;
    if (typeof reloadConfig === 'function') {
      try {
        config = await reloadConfig(ctx, { generation: epoch, signal: record.controller.signal });
      } catch (error) {
        const reason = errorReason(error);
        recordWarning(`reloadConfig failed: ${reason}`);
        return abortEpoch(record, { mounted: false, error: reason, generation });
      }
      if (!record.isCurrent()) return abortEpoch(record, { mounted: false, stale: true, generation });
    }

    let surface;
    if (typeof mountSurface === 'function') {
      const { scope, controller, isCurrent } = record;
      const mountContext = {
        config, generation: epoch, signal: controller.signal, isCurrent,
        addListener: scope.addListener, on: scope.on, addTimer: scope.addTimer,
        setTimeout: scope.setTimeout, setInterval: scope.setInterval,
        addOverlay: scope.addOverlay, addWidget: scope.addWidget,
      };
      try {
        surface = await mountSurface(ctx, mountContext);
      } catch (error) {
        const reason = errorReason(error);
        recordWarning(`mountSurface failed: ${reason}`);
        return abortEpoch(record, { mounted: false, error: reason, generation });
      }
      if (!record.isCurrent()) {
        record.scope.adopt(surface);
        record.scope.dispose();
        if (record.scope.activeListeners > 0) liveScopes.add(record.scope);
        else liveScopes.delete(record.scope);
        if (inFlightEpoch === record) inFlightEpoch = null;
        record.teardownStarted = true;
        await runSurfaceTeardown(surface, ctx);
        return { mounted: false, stale: true, generation };
      }
    }

    record.scope.adopt(surface);
    record.surface = surface;
    if (inFlightEpoch === record) inFlightEpoch = null;
    activeEpoch = record;
    return { mounted: true, generation: epoch, config, surface };
  }

  async function unmount() {
    if (activeEpoch === null && inFlightEpoch === null) {
      await pendingTeardown;
      return { unmounted: true, generation };
    }
    generation += 1;
    await retireCurrentWork();
    return { unmounted: true, generation };
  }

  function detachShutdownListener() {
    if (shutdownSubscription === null) return;
    try {
      if (shutdownSubscription.off() !== false) shutdownSubscription = null;
      else recordWarning('failed to detach listener for "session_shutdown".');
    } catch (error) {
      recordWarning(`failed to detach listener for "session_shutdown": ${errorReason(error)}`);
    }
  }

  async function dispose() {
    disposed = true;
    watch.unregister();
    watch.detach();
    detachShutdownListener();
    if (activeEpoch !== null || inFlightEpoch !== null) generation += 1;
    await retireCurrentWork();
    return { disposed: true, generation };
  }

  const sumScope = key => {
    let total = 0;
    for (const scope of liveScopes) total += scope[key];
    return total;
  };

  return {
    mount, unmount, dispose, shutdown: dispose,
    registerWatch: watch.register,
    unregisterWatch: watch.unregister,
    getWarnings: () => [...warningList],
    getWatchState: watch.getState,
    get registrationId() { return watch.registrationId; },
    get generation() { return generation; },
    get mounted() { return activeEpoch !== null && !disposed; },
    get disposed() { return disposed; },
    get activeListeners() { return watch.activeListeners + (shutdownSubscription === null ? 0 : 1) + sumScope('activeListeners'); },
    get activeTimers() { return sumScope('activeTimers'); },
    get activeOverlays() { return sumScope('activeOverlays'); },
    get activeWidgets() { return sumScope('activeWidgets'); },
  };
}
