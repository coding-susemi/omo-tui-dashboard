import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CONFIG_WATCH_CHANNELS,
  DEFAULT_WATCH_REGISTRATION_ID,
  createModeLifecycle,
} from '../src/lifecycle.mjs';

function createDeferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function createSenpiBus() {
  const listeners = new Map();
  return {
    on(channel, fn) {
      let set = listeners.get(channel);
      if (!set) { set = new Set(); listeners.set(channel, set); }
      set.add(fn);
      return () => { set.delete(fn); };
    },
    emit(channel, payload) {
      for (const fn of [...(listeners.get(channel) ?? [])]) fn(payload);
    },
    listenerCount(channel) { return listeners.get(channel)?.size ?? 0; },
    totalListeners() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

function createPiHarness({ bus = createSenpiBus(), returnHookUnsub = false } = {}) {
  const hookMap = new Map();
  return {
    bus,
    events: bus,
    on(eventName, handler) {
      let set = hookMap.get(eventName);
      if (!set) { set = new Set(); hookMap.set(eventName, set); }
      set.add(handler);
      if (returnHookUnsub) return () => { set.delete(handler); };
      return undefined;
    },
    async emitHook(eventName, payload) {
      const results = [];
      for (const fn of [...(hookMap.get(eventName) ?? [])]) results.push(await fn(payload));
      return results;
    },
    hookCount(eventName) { return hookMap.get(eventName)?.size ?? 0; },
  };
}

function isSenpiWatchTarget(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.path === 'string'
    && (value.kind === 'file' || value.kind === 'dir')
    && (value.filterGlobs === undefined || (Array.isArray(value.filterGlobs) && value.filterGlobs.every(g => typeof g === 'string')));
}

function isSenpiWatchRegistration(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.id === 'string'
    && typeof value.displayName === 'string'
    && Array.isArray(value.targets) && value.targets.every(isSenpiWatchTarget)
    && (value.validate === undefined || typeof value.validate === 'function');
}

function isSenpiWatchUnregistration(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.id === 'string';
}

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'tui-modes-lifecycle-'));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('emits Senpi-compatible config-watch:register, re-registers on late config-watch:ready, and unregisters on session_shutdown', async () => {
  await withTempDir(async dir => {
    for (const [label, bus] of [['senpi-bus', createSenpiBus()], ['node-emitter', new EventEmitter()]]) {
      const registrations = [];
      const unregistrations = [];
      const pi = createPiHarness({ bus, returnHookUnsub: label === 'senpi-bus' });
      const env = { OMO_CODING_AGENT_DIR: dir };

      // Register listener AFTER lifecycle creation to prove late config-watch:ready re-registers.
      const lifecycle = createModeLifecycle({ pi, env });
      const expectedListeners = label === 'senpi-bus' ? 5 : 4;
      assert.equal(lifecycle.activeListeners, expectedListeners, label);
      assert.equal(lifecycle.registrationId, DEFAULT_WATCH_REGISTRATION_ID, label);

      const onReg = payload => registrations.push(payload);
      const onUnreg = payload => unregistrations.push(payload);
      const offReg = bus.on(CONFIG_WATCH_CHANNELS.register, onReg);
      const offUnreg = bus.on(CONFIG_WATCH_CHANNELS.unregister, onUnreg);

      assert.equal(registrations.length, 0, label);
      bus.emit(CONFIG_WATCH_CHANNELS.ready, { enabled: false });
      assert.equal(registrations.length, 0, label);
      assert.equal(lifecycle.getWatchState().ready, false, label);

      bus.emit(CONFIG_WATCH_CHANNELS.ready, { enabled: true });
      assert.equal(registrations.length, 1, label);
      assert.equal(lifecycle.getWatchState().ready, true, label);
      assert.equal(isSenpiWatchRegistration(registrations[0]), true, label);
      assert.deepEqual(registrations[0].targets, [
        { path: resolve(dir, 'tui-modes.json'), kind: 'file' },
        { path: resolve(dir, 'tui-mods'), kind: 'dir', filterGlobs: ['*.mjs'] },
      ], label);

      await pi.emitHook('session_shutdown', { reason: 'reload' });
      assert.equal(unregistrations.length, 1, label);
      assert.equal(isSenpiWatchUnregistration(unregistrations[0]), true, label);
      assert.deepEqual(unregistrations[0], { id: DEFAULT_WATCH_REGISTRATION_ID }, label);
      assert.equal(lifecycle.disposed, true, label);
      assert.equal(lifecycle.activeListeners, 0, label);
      if (label === 'senpi-bus') assert.equal(pi.hookCount('session_shutdown'), 0);

      // Late ready after shutdown must not re-register.
      bus.emit(CONFIG_WATCH_CHANNELS.ready, { enabled: true });
      assert.equal(registrations.length, 1, label);

      // Detach test observers and confirm zero bus listeners remain externally.
      if (typeof offReg === 'function') { offReg(); offUnreg(); }
      else { bus.off(CONFIG_WATCH_CHANNELS.register, onReg); bus.off(CONFIG_WATCH_CHANNELS.unregister, onUnreg); }
      for (const ch of Object.values(CONFIG_WATCH_CHANNELS)) assert.equal(bus.listenerCount(ch), 0, `${label}:${ch}`);
    }
  });
});

test('validate returns {ok:false,errors} on bad or non-object JSON and keeps generation unchanged', async () => {
  await withTempDir(async dir => {
    const configPath = join(dir, 'tui-modes.json');
    const modsDir = join(dir, 'tui-mods');
    const registrations = [];
    const pi = createPiHarness();
    const offReg = pi.bus.on(CONFIG_WATCH_CHANNELS.register, payload => registrations.push(payload));

    const lifecycle = createModeLifecycle({ pi, configPath, modsDir });
    await lifecycle.mount({ ui: {} });
    const mountedGen = lifecycle.generation;
    assert.equal(mountedGen, 1);
    assert.equal(registrations.length, 1);

    const { validate } = registrations[0];
    // Missing file (ENOENT) is valid (defaults apply).
    assert.deepEqual(await validate([configPath]), { ok: true });

    // Corrupt JSON fails validation without bumping generation or unmounting.
    await writeFile(configPath, '{ "preset": ', 'utf8');
    const badJson = await validate([configPath]);
    assert.equal(badJson.ok, false);
    assert.equal(Array.isArray(badJson.errors), true);
    assert.equal(badJson.errors.length, 1);
    assert.match(badJson.errors[0], /Invalid JSON in tui-modes\.json/);
    assert.equal(lifecycle.generation, mountedGen);
    assert.equal(lifecycle.mounted, true);

    // Mod-only path change does not fail config JSON parsing.
    assert.deepEqual(await validate([join(modsDir, 'sample.mjs')]), { ok: true });

    // Non-object JSON fails validation.
    await writeFile(configPath, '[1, 2, 3]', 'utf8');
    const nonObject = await validate([configPath]);
    assert.equal(nonObject.ok, false);
    assert.deepEqual(nonObject.errors, ['tui-modes.json must contain a JSON object.']);
    assert.equal(lifecycle.generation, mountedGen);

    // BOM-prefixed valid JSON object passes validation.
    await writeFile(configPath, '\uFEFF{"preset":"compact"}', 'utf8');
    assert.deepEqual(await validate([configPath]), { ok: true });
    assert.equal(lifecycle.generation, mountedGen);

    offReg();
    await lifecycle.dispose();
    assert.equal(pi.bus.totalListeners(), 0);
  });
});

test('config-watch:changed, reloaded, and rejected update watch state and sanitize untrusted text without self-reloading', async () => {
  const pi = createPiHarness();
  let reloadConfigCalls = 0;
  let mountCalls = 0;
  let teardownCalls = 0;
  let ctxReloadCalls = 0;
  const warnings = [];

  const lifecycle = createModeLifecycle({
    pi,
    warnings,
    reloadConfig: async () => { reloadConfigCalls += 1; return { preset: 'standard' }; },
    mountSurface: async () => { mountCalls += 1; return { id: 'mounted' }; },
    teardownSurface: async () => { teardownCalls += 1; },
  });

  await lifecycle.mount({ reload: async () => { ctxReloadCalls += 1; } });
  const initialGen = lifecycle.generation;
  assert.equal(reloadConfigCalls, 1);
  assert.equal(mountCalls, 1);

  pi.bus.emit(CONFIG_WATCH_CHANNELS.changed, { registrationId: 'tui-modes', paths: ['/a/tui-modes.json'], deferred: true });
  assert.deepEqual(lifecycle.getWatchState().lastEvent, {
    type: 'changed', registrationId: 'tui-modes', paths: ['/a/tui-modes.json'], deferred: true,
  });

  pi.bus.emit(CONFIG_WATCH_CHANNELS.reloaded, { registrationId: 'tui-modes', paths: ['/a/tui-modes.json'] });
  assert.deepEqual(lifecycle.getWatchState().lastEvent, {
    type: 'reloaded', registrationId: 'tui-modes', paths: ['/a/tui-modes.json'],
  });

  // Foreign registration events are ignored silently without mutating state.
  pi.bus.emit(CONFIG_WATCH_CHANNELS.rejected, { registrationId: 'other-ext', paths: ['/x'], errors: ['foreign'] });
  assert.equal(lifecycle.getWatchState().lastEvent.type, 'reloaded');
  assert.equal(warnings.length, 0);

  // Untrusted ANSI/OSC/control chars in rejected errors are sanitized and keep generation unchanged.
  pi.bus.emit(CONFIG_WATCH_CHANNELS.rejected, {
    registrationId: 'tui-modes',
    paths: ['\x1b[31m/a/tui-modes.json\x1b[0m'],
    errors: ['\x1b]0;pwn\x07bad\tjson\x1b[31m!\x1b[0m'],
  });
  const rejected = lifecycle.getWatchState();
  assert.equal(rejected.lastEvent.type, 'rejected');
  assert.deepEqual(rejected.lastEvent.paths, ['/a/tui-modes.json']);
  assert.deepEqual(rejected.rejectedErrors, ['bad json!']);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /\x1b|[\x00-\x1f]/);

  // Malformed payloads warn cleanly without throwing.
  pi.bus.emit(CONFIG_WATCH_CHANNELS.changed, null);
  pi.bus.emit(CONFIG_WATCH_CHANNELS.ready, { enabled: 'yes' });
  assert.equal(warnings.length, 3);

  // None of the config-watch events self-reloaded or altered generation.
  assert.equal(lifecycle.generation, initialGen);
  assert.equal(reloadConfigCalls, 1);
  assert.equal(mountCalls, 1);
  assert.equal(teardownCalls, 0);
  assert.equal(ctxReloadCalls, 0);

  await lifecycle.dispose();
  assert.equal(pi.bus.totalListeners(), 0);
});

test('10x full reload cycles and 10x in-instance remounts dispose resources pre-mount and leave 0 counters and 0 bus listeners', async () => {
  const sharedBus = createSenpiBus();
  const surfaceBus = createSenpiBus();
  const unregistered = [];
  const offUnreg = sharedBus.on(CONFIG_WATCH_CHANNELS.unregister, payload => unregistered.push(payload));

  let hiddenOverlays = 0;
  let clearedWidgets = 0;
  let clearedTimers = 0;
  let teardowns = 0;

  // Part A: 10 full Senpi reload cycles (create -> mount -> session_shutdown).
  for (let i = 0; i < 10; i += 1) {
    const pi = createPiHarness({ bus: sharedBus, returnHookUnsub: true });
    const clearedKeys = [];
    const ctx = { ui: { setWidget: (key, val) => { if (val === undefined) { clearedWidgets += 1; clearedKeys.push(key); } } } };
    const lifecycle = createModeLifecycle({
      pi,
      mountSurface: async (_ctx, scope) => {
        scope.on(surfaceBus, 'tick', () => {});
        scope.addTimer({ clear: () => { clearedTimers += 1; } });
        scope.addOverlay({ hide: () => { hiddenOverlays += 1; } });
        scope.addWidget('tui-modes-summary');
        return { cycle: i };
      },
      teardownSurface: async () => { teardowns += 1; },
    });
    const res = await lifecycle.mount(ctx);
    assert.equal(res.mounted, true);
    assert.equal(lifecycle.activeListeners, 6);
    assert.equal(lifecycle.activeTimers, 1);
    assert.equal(lifecycle.activeOverlays, 1);
    assert.equal(lifecycle.activeWidgets, 1);
    assert.equal(surfaceBus.listenerCount('tick'), 1);

    await pi.emitHook('session_shutdown', { reason: 'reload' });
    assert.equal(lifecycle.activeListeners, 0);
    assert.equal(lifecycle.activeTimers, 0);
    assert.equal(lifecycle.activeOverlays, 0);
    assert.equal(lifecycle.activeWidgets, 0);
    assert.deepEqual(clearedKeys, ['tui-modes-summary']);
    assert.equal(surfaceBus.totalListeners(), 0);
  }
  assert.equal(unregistered.length, 10);
  assert.equal(hiddenOverlays, 10);
  assert.equal(clearedWidgets, 10);
  assert.equal(clearedTimers, 10);
  assert.equal(teardowns, 10);
  offUnreg();
  assert.equal(sharedBus.totalListeners(), 0);

  // Part B: 10 in-instance remounts verify previous resources are disposed BEFORE next mountSurface runs.
  const pi2 = createPiHarness({ returnHookUnsub: true });
  const eventsOrder = [];
  const lifecycle2 = createModeLifecycle({
    pi: pi2,
    mountSurface: async (_ctx, scope) => {
      const gen = scope.generation;
      assert.equal(surfaceBus.listenerCount('remount'), 0, 'prior listener must be gone pre-mount');
      assert.equal(lifecycle2.activeTimers, 0, 'prior timer must be gone pre-mount');
      assert.equal(lifecycle2.activeOverlays, 0, 'prior overlay must be gone pre-mount');
      eventsOrder.push(`mount:${gen}`);
      scope.on(surfaceBus, 'remount', () => {});
      scope.setInterval(() => {}, 60_000);
      scope.addOverlay({ hide: () => { eventsOrder.push(`hide:${gen}`); } });
      scope.addWidget({ clear: () => { eventsOrder.push(`widget:${gen}`); } });
      return { gen };
    },
    teardownSurface: async surface => { eventsOrder.push(`teardown:${surface.gen}`); },
  });

  let prevGen = 0;
  for (let i = 0; i < 10; i += 1) {
    const res = await lifecycle2.mount({ ui: {} });
    assert.equal(res.mounted, true);
    assert.equal(lifecycle2.generation > prevGen, true);
    prevGen = lifecycle2.generation;
  }
  assert.equal(lifecycle2.generation, 10);
  assert.equal(surfaceBus.listenerCount('remount'), 1);
  assert.equal(eventsOrder.indexOf('teardown:1') < eventsOrder.indexOf('mount:2'), true);

  await lifecycle2.unmount();
  assert.equal(lifecycle2.activeTimers, 0);
  assert.equal(lifecycle2.activeOverlays, 0);
  assert.equal(lifecycle2.activeWidgets, 0);
  assert.equal(surfaceBus.totalListeners(), 0);

  await lifecycle2.dispose();
  assert.equal(lifecycle2.activeListeners, 0);
  assert.equal(pi2.bus.totalListeners(), 0);
});

test('double unmount and double dispose are idempotent with single teardown and single unregister', async () => {
  const pi = createPiHarness({ returnHookUnsub: true });
  const unregisters = [];
  const offUnreg = pi.bus.on(CONFIG_WATCH_CHANNELS.unregister, p => unregisters.push(p));

  const teardownGate = createDeferred();
  let teardownCalls = 0;
  let overlayHides = 0;
  let timerClears = 0;
  let widgetClears = 0;

  const lifecycle = createModeLifecycle({
    pi,
    mountSurface: async (_ctx, scope) => {
      const overlay = { hide: () => { overlayHides += 1; } };
      scope.addOverlay(overlay);
      scope.addTimer({ clear: () => { timerClears += 1; } });
      scope.addWidget({ clear: () => { widgetClears += 1; } });
      // Also return same overlay reference to prove deduplicated single hide.
      return { overlays: [overlay] };
    },
    teardownSurface: async () => {
      teardownCalls += 1;
      await teardownGate.promise;
    },
  });

  await lifecycle.mount({});
  const u1 = lifecycle.unmount();
  const u2 = lifecycle.unmount();
  teardownGate.resolve();
  const [r1, r2] = await Promise.all([u1, u2]);
  await lifecycle.unmount();

  assert.equal(r1.unmounted, true);
  assert.equal(r2.unmounted, true);
  assert.equal(teardownCalls, 1);
  assert.equal(overlayHides, 1);
  assert.equal(timerClears, 1);
  assert.equal(widgetClears, 1);

  await Promise.all([lifecycle.dispose(), lifecycle.dispose(), pi.emitHook('session_shutdown', { reason: 'quit' })]);
  assert.equal(unregisters.length, 1);
  assert.equal(lifecycle.activeListeners, 0);
  offUnreg();
  assert.equal(pi.bus.totalListeners(), 0);
});

test('stale async mountSurface and reloadConfig promises retire synchronously pre-await and leave 0 ghosts', async () => {
  const pi = createPiHarness({ returnHookUnsub: true });
  const surfaceBus = createSenpiBus();
  const entered1 = createDeferred();
  const gate1 = createDeferred();
  const tornDown = [];
  let lateOverlayHides = 0;
  let lateTimerClears = 0;
  let lateScope = null;
  let abortedSync = false;

  const lifecycle = createModeLifecycle({
    pi,
    mountSurface: async (ctx, scope) => {
      if (ctx.id === 'slow-1') {
        lateScope = scope;
        scope.signal.addEventListener('abort', () => { abortedSync = true; });
        scope.on(surfaceBus, 's1', () => {});
        scope.addOverlay({ hide: () => { lateOverlayHides += 1; } });
        entered1.resolve();
        await gate1.promise;
        // Late registration after retirement must immediately dispose / refuse to attach.
        scope.on(surfaceBus, 's1-late', () => {});
        const lateTimer = scope.setInterval(() => {}, 60_000);
        assert.equal(lateTimer, null);
        return {
          name: 'stale-1',
          overlays: [{ hide: () => { lateOverlayHides += 1; } }],
          timers: [{ clear: () => { lateTimerClears += 1; } }],
        };
      }
      scope.on(surfaceBus, 's2', () => {});
      return { name: 'live-2' };
    },
    teardownSurface: async surface => { tornDown.push(surface.name); },
  });

  // Same-tick unmount before priorTeardown microtask settles never invokes mountSurface.
  const sameTickMount = lifecycle.mount({ id: 'never-entered' });
  assert.equal(lifecycle.generation, 1);
  const sameTickUnmount = lifecycle.unmount();
  assert.equal(lifecycle.generation, 2);
  const [sameTickMountRes] = await Promise.all([sameTickMount, sameTickUnmount]);
  assert.equal(sameTickMountRes.stale, true);

  // Start slow mount 1; wait until mountSurface has registered resources and suspended.
  const mount1 = lifecycle.mount({ id: 'slow-1' });
  assert.equal(lifecycle.generation, 3);
  await entered1.promise;
  assert.equal(surfaceBus.listenerCount('s1'), 1);

  const unmountPromise = lifecycle.unmount();
  // Synchronous pre-await epoch retirement and abort.
  assert.equal(lifecycle.generation, 4);
  assert.equal(abortedSync, true);
  assert.equal(surfaceBus.listenerCount('s1'), 0);
  assert.equal(lateOverlayHides, 1);
  await unmountPromise;

  // Mount live surface 2 while stale mount 1 is STILL pending.
  const res2 = await lifecycle.mount({ id: 'fast-2' });
  assert.equal(res2.mounted, true);
  assert.equal(lifecycle.generation, 5);
  assert.equal(surfaceBus.listenerCount('s2'), 1);

  // Now resolve stale mount 1; it must tear down stale-1 without touching live-2.
  gate1.resolve();
  const res1 = await mount1;
  assert.equal(res1.mounted, false);
  assert.equal(res1.stale, true);
  assert.deepEqual(tornDown, ['stale-1']);
  assert.equal(lateOverlayHides, 2);
  assert.equal(lateTimerClears, 1);
  assert.equal(surfaceBus.listenerCount('s1-late'), 0);
  assert.equal(surfaceBus.listenerCount('s2'), 1);
  assert.equal(lifecycle.mounted, true);
  assert.equal(lateScope.isCurrent(), false);

  await lifecycle.dispose();
  assert.deepEqual(tornDown, ['stale-1', 'live-2']);
  assert.equal(surfaceBus.totalListeners(), 0);
  assert.equal(pi.bus.totalListeners(), 0);
  assert.equal(lifecycle.activeListeners, 0);
  assert.equal(lifecycle.activeTimers, 0);
  assert.equal(lifecycle.activeOverlays, 0);
});

test('stale reloadConfig aborts before mountSurface, and erroring hooks or broken buses isolate failures cleanly', async () => {
  const enteredCfg = createDeferred();
  const gate = createDeferred();
  let reloadCfgEnteredCount = 0;
  let reloadCfgAbortedSync = false;
  let reloadCfgSawAborted = false;
  let mountSurfaceCalls = 0;
  const warnings = [];
  const piA = createPiHarness({ returnHookUnsub: true });

  const lifecycleA = createModeLifecycle({
    pi: piA,
    warnings,
    reloadConfig: async (ctx, { signal }) => {
      if (ctx.id === 'cancelled') {
        reloadCfgEnteredCount += 1;
        signal.addEventListener('abort', () => { reloadCfgAbortedSync = true; });
        enteredCfg.resolve();
        await gate.promise;
        reloadCfgSawAborted = signal.aborted;
        return { cancelled: signal.aborted };
      }
      if (ctx.id === 'throw-cfg') throw new Error('\x1b[31mcfg boom\x1b[0m');
      return { preset: 'compact' };
    },
    mountSurface: async (ctx, scope) => {
      mountSurfaceCalls += 1;
      scope.addOverlay({ hide: () => {} });
      if (ctx.id === 'throw-mount') throw new Error('mount boom');
      return { dispose: () => { throw new Error('dispose boom'); } };
    },
  });

  // Superseded while actually in-flight inside reloadConfig aborts synchronously and never calls mountSurface.
  const cancelledMount = lifecycleA.mount({ id: 'cancelled' });
  await enteredCfg.promise;
  assert.equal(reloadCfgEnteredCount, 1);
  assert.equal(reloadCfgAbortedSync, false);
  const unmountCancelled = lifecycleA.unmount();
  assert.equal(reloadCfgAbortedSync, true);
  await unmountCancelled;
  gate.resolve();
  const cancelledRes = await cancelledMount;
  assert.equal(cancelledRes.stale, true);
  assert.equal(reloadCfgSawAborted, true);
  assert.equal(mountSurfaceCalls, 0);

  // Throwing reloadConfig & throwing mountSurface leave 0 ghost resources and record sanitized warnings.
  const cfgFail = await lifecycleA.mount({ id: 'throw-cfg' });
  assert.equal(cfgFail.mounted, false);
  assert.equal(cfgFail.error, 'cfg boom');
  const mountFail = await lifecycleA.mount({ id: 'throw-mount' });
  assert.equal(mountFail.mounted, false);
  assert.equal(lifecycleA.activeOverlays, 0);

  // Throwing surface disposer is contained on dispose.
  await lifecycleA.mount({ id: 'ok' });
  await lifecycleA.dispose();
  assert.equal(lifecycleA.activeListeners, 0);
  assert.equal(warnings.some(w => w.includes('teardownSurface failed: dispose boom')), true);

  // Independent second instance shares no singleton state; broken bus reports honest non-zero activeListeners.
  const brokenBus = { on() {}, emit() {} };
  const brokenWarnings = [];
  const lifecycleB = createModeLifecycle({
    pi: { events: brokenBus },
    registrationId: 'tui-modes-b',
    warnings: msg => {
      brokenWarnings.push(msg);
      if (brokenWarnings.length === 1) throw new Error('sink error');
    },
  });
  assert.equal(lifecycleB.generation, 0);
  assert.equal(lifecycleB.registrationId, 'tui-modes-b');
  await lifecycleB.dispose();
  assert.equal(lifecycleB.activeListeners, 4);
  assert.equal(lifecycleB.getWarnings().some(w => w.includes('warning sink failed: sink error')), true);
});

test('Senpi config-watch:ready -> handleRegistration -> rebuildWatchers feedback loop does not recurse or duplicate rebuilds', async () => {
  const bus = createSenpiBus();
  const pi = createPiHarness({ bus, returnHookUnsub: true });
  const registrations = new Map();
  let rebuilds = 0;

  function rebuildWatchers() {
    rebuilds += 1;
    assert.equal(rebuilds <= 5, true, 'must never enter an infinite rebuild loop');
    bus.emit(CONFIG_WATCH_CHANNELS.ready, { enabled: true });
  }

  // Simulate Senpi config-reload loading AFTER lifecycle creation (late config-watch:ready).
  const lifecycle = createModeLifecycle({ pi });

  const offReg = bus.on(CONFIG_WATCH_CHANNELS.register, payload => {
    assert.equal(isSenpiWatchRegistration(payload), true);
    assert.equal(Object.isFrozen(payload), true);
    assert.equal(Object.isFrozen(payload.targets), true);
    if (registrations.get(payload.id) !== payload) {
      registrations.set(payload.id, payload);
      rebuildWatchers();
    }
  });

  // Initial session_start rebuildWatchers triggers late config-watch:ready -> registers once -> 1 rebuild -> stops.
  rebuildWatchers();
  assert.equal(rebuilds, 2);
  assert.equal(registrations.size, 1);
  const storedPayload = registrations.get(DEFAULT_WATCH_REGISTRATION_ID);

  // Subsequent config-watch:ready (e.g., project_trust or sibling extension) re-emits the identical frozen reference;
  // Senpi deduplicates via `!==` so no redundant rebuild occurs.
  bus.emit(CONFIG_WATCH_CHANNELS.ready, { enabled: true });
  assert.equal(rebuilds, 2);
  assert.equal(registrations.get(DEFAULT_WATCH_REGISTRATION_ID), storedPayload);

  offReg();
  await lifecycle.dispose();
  assert.equal(lifecycle.activeListeners, 0);
  assert.equal(bus.totalListeners(), 0);
});

test('stale epoch returning shared widget key never clobbers live epoch while still clearing exclusive stale widgets', async () => {
  const pi = createPiHarness({ returnHookUnsub: true });
  const entered1 = createDeferred();
  const gate1 = createDeferred();
  const widgetOps = [];
  const ctx = {
    ui: {
      setWidget(key, val) {
        widgetOps.push([key, val === undefined ? 'CLEAR' : val]);
      },
    },
  };

  const lifecycle = createModeLifecycle({
    pi,
    mountSurface: async (c, scope) => {
      if (c.id === 'slow-1') {
        scope.addWidget('tui-modes-summary');
        c.ui.setWidget('tui-modes-summary', 'epoch-1');
        entered1.resolve();
        await gate1.promise;
        // Returns both the shared widget key (already owned by epoch-2) and an exclusive stale-only widget key.
        return { widgets: ['tui-modes-summary', 'stale-only-widget'] };
      }
      scope.addWidget('tui-modes-summary');
      c.ui.setWidget('tui-modes-summary', 'epoch-2');
      return { widgets: ['tui-modes-summary'] };
    },
  });

  const mount1 = lifecycle.mount({ ...ctx, id: 'slow-1' });
  await entered1.promise;
  await lifecycle.mount({ ...ctx, id: 'fast-2' });
  gate1.resolve();
  const staleRes = await mount1;
  assert.equal(staleRes.stale, true);

  assert.deepEqual(widgetOps, [
    ['tui-modes-summary', 'epoch-1'],
    ['tui-modes-summary', 'CLEAR'],
    ['tui-modes-summary', 'epoch-2'],
    ['stale-only-widget', 'CLEAR'],
  ]);

  // Final unmount clears epoch-2's live widget exactly once.
  await lifecycle.unmount();
  assert.deepEqual(widgetOps.at(-1), ['tui-modes-summary', 'CLEAR']);
  assert.equal(widgetOps.filter(([k, v]) => k === 'tui-modes-summary' && v === 'CLEAR').length, 2);

  await lifecycle.dispose();
  assert.equal(lifecycle.activeListeners, 0);
  assert.equal(lifecycle.activeWidgets, 0);
  assert.equal(pi.bus.totalListeners(), 0);
});

test('same-epoch widget remove/re-add renews ownership, fences repeated old releases, and keeps stale epochs fenced', async () => {
  const pi = createPiHarness({ returnHookUnsub: true });
  const widgets = new Map();
  const key = 'tui-modes-summary';
  const ctx = {
    ui: {
      setWidget(k, v) {
        if (v === undefined) widgets.delete(k);
        else widgets.set(k, v);
      },
    },
  };

  let capturedRemove1;
  let capturedRemove2;
  let capturedScope1;
  const lifecycle = createModeLifecycle({
    pi,
    mountSurface: async (c, scope) => {
      if (c.phase === 'remove-readd') {
        capturedScope1 = scope;
        c.ui.setWidget(key, 1);
        capturedRemove1 = scope.addWidget(key);
        capturedRemove1();
        assert.equal(widgets.has(key), false);
        assert.equal(lifecycle.activeWidgets, 0);

        c.ui.setWidget(key, 2);
        capturedRemove2 = scope.addWidget(key);
        // Repeated old release after replacement must not remove the replacement.
        capturedRemove1();
        assert.equal(widgets.get(key), 2);
        assert.equal(lifecycle.activeWidgets, 1);
        return { phase: c.phase };
      }
      if (c.phase === 'overwrite') {
        c.ui.setWidget(key, 10);
        const r1 = scope.addWidget(key);
        c.ui.setWidget(key, 20);
        scope.addWidget(key);
        r1();
        assert.equal(widgets.get(key), 20);
        assert.equal(lifecycle.activeWidgets, 1);
        return { phase: c.phase };
      }
      c.ui.setWidget(key, 30);
      scope.addWidget(key);
      return { phase: c.phase };
    },
  });

  // Case 1: remove -> re-add -> repeated old release -> unmount clears renewed widget.
  assert.equal((await lifecycle.mount({ ...ctx, phase: 'remove-readd' })).mounted, true);
  assert.equal(widgets.get(key), 2);
  capturedRemove1();
  assert.equal(widgets.get(key), 2);
  await lifecycle.unmount();
  assert.equal(lifecycle.activeWidgets, 0);
  assert.equal(widgets.size, 0);
  // Old release after unmount is also a safe no-op.
  capturedRemove2();
  assert.equal(widgets.size, 0);

  // Case 2: active overwrite -> old release cannot remove replacement -> unmount clears once.
  assert.equal((await lifecycle.mount({ ...ctx, phase: 'overwrite' })).mounted, true);
  assert.equal(widgets.get(key), 20);
  await lifecycle.unmount();
  assert.equal(lifecycle.activeWidgets, 0);
  assert.equal(widgets.size, 0);

  // Case 3: stale scope from retired epoch cannot renew ownership or clobber new live epoch.
  assert.equal((await lifecycle.mount({ ...ctx, phase: 'live-next' })).mounted, true);
  assert.equal(widgets.get(key), 30);
  capturedScope1.addWidget(key);
  assert.equal(widgets.get(key), 30);
  assert.equal(lifecycle.activeWidgets, 1);

  await lifecycle.dispose();
  assert.equal(widgets.size, 0);
  assert.equal(lifecycle.activeWidgets, 0);
  assert.equal(lifecycle.activeListeners, 0);
  assert.equal(pi.bus.totalListeners(), 0);
});

test('widget ownership normalizes by logical UI key across distinct {key} descriptors, mixed string/object, adopt, and stale epochs', async () => {
  const pi = createPiHarness({ returnHookUnsub: true });
  const widgets = new Map();
  const clearCounts = new Map();
  const key = 'tui-modes-summary';
  const ctx = {
    ui: {
      setWidget(k, v) {
        if (v === undefined) {
          widgets.delete(k);
          clearCounts.set(k, (clearCounts.get(k) ?? 0) + 1);
        } else {
          widgets.set(k, v);
        }
      },
    },
  };

  let staleRelease;
  let activeRelease;
  const enteredSlow = createDeferred();
  const gateSlow = createDeferred();

  const lifecycle = createModeLifecycle({
    pi,
    mountSurface: async (c, scope) => {
      if (c.case === 'obj-obj') {
        c.ui.setWidget(key, 1);
        staleRelease = scope.addWidget({ key });
        c.ui.setWidget(key, 2);
        activeRelease = scope.addWidget({ key });
        assert.equal(lifecycle.activeWidgets, 1);
        return { widgets: [{ key }, key] };
      }
      if (c.case === 'obj-str-adopt') {
        c.ui.setWidget(key, 'v1');
        staleRelease = scope.addWidget({ key });
        c.ui.setWidget(key, 'v2');
        activeRelease = scope.addWidget(key);
        assert.equal(lifecycle.activeWidgets, 1);
        return { widgets: [{ key }] };
      }
      if (c.case === 'str-obj-remove-readd') {
        c.ui.setWidget(key, 'a');
        staleRelease = scope.addWidget(key);
        staleRelease();
        assert.equal(widgets.size, 0);
        assert.equal(lifecycle.activeWidgets, 0);
        c.ui.setWidget(key, 'b');
        activeRelease = scope.addWidget({ key });
        staleRelease();
        assert.equal(widgets.get(key), 'b');
        assert.equal(lifecycle.activeWidgets, 1);
        return { widgets: [key] };
      }
      if (c.case === 'adopt-preserves-releaser') {
        c.ui.setWidget(key, 'adopted');
        activeRelease = scope.addWidget({ key });
        return { widgets: [key, { key }] };
      }
      if (c.case === 'stale-slow') {
        c.ui.setWidget(key, 'old-epoch');
        scope.addWidget({ key });
        enteredSlow.resolve();
        await gateSlow.promise;
        scope.addWidget({ key });
        scope.addWidget(key);
        return { widgets: [{ key }, key, { key: 'stale-only' }, 'stale-only'] };
      }
      c.ui.setWidget(key, 'live-epoch');
      scope.addWidget({ key });
      return { widgets: [key] };
    },
  });

  // 1. Distinct {key} -> {key} replacement + mixed adopt: old release is no-op, counts stay 1, unmount clears once.
  clearCounts.clear();
  assert.equal((await lifecycle.mount({ ...ctx, case: 'obj-obj' })).mounted, true);
  staleRelease();
  staleRelease();
  assert.deepEqual([widgets.get(key), widgets.size, lifecycle.activeWidgets], [2, 1, 1]);
  await lifecycle.unmount();
  assert.deepEqual([widgets.size, lifecycle.activeWidgets, clearCounts.get(key)], [0, 0, 1]);
  activeRelease();
  assert.equal(clearCounts.get(key), 1);

  // 2. Mixed {key} -> string overwrite + {key} adopt: old release is no-op, unmount clears once.
  clearCounts.clear();
  assert.equal((await lifecycle.mount({ ...ctx, case: 'obj-str-adopt' })).mounted, true);
  staleRelease();
  assert.deepEqual([widgets.get(key), widgets.size, lifecycle.activeWidgets], ['v2', 1, 1]);
  await lifecycle.unmount();
  assert.deepEqual([widgets.size, lifecycle.activeWidgets, clearCounts.get(key)], [0, 0, 1]);

  // 3. Mixed string remove -> {key} re-add + string adopt: renewed ownership clears on unmount.
  clearCounts.clear();
  assert.equal((await lifecycle.mount({ ...ctx, case: 'str-obj-remove-readd' })).mounted, true);
  staleRelease();
  assert.deepEqual([widgets.get(key), widgets.size, lifecycle.activeWidgets], ['b', 1, 1]);
  await lifecycle.unmount();
  assert.deepEqual([widgets.size, lifecycle.activeWidgets, clearCounts.get(key)], [0, 0, 2]);

  // 4. adopt with mixed string/{key} does not break the active releaser or inflate activeWidgets.
  clearCounts.clear();
  assert.equal((await lifecycle.mount({ ...ctx, case: 'adopt-preserves-releaser' })).mounted, true);
  assert.deepEqual([widgets.size, lifecycle.activeWidgets], [1, 1]);
  activeRelease();
  assert.deepEqual([widgets.size, lifecycle.activeWidgets, clearCounts.get(key)], [0, 0, 1]);
  await lifecycle.unmount();
  assert.equal(clearCounts.get(key), 1);

  // 5. Cross-epoch stale {key}/string mix cannot clobber live epoch, while clearing exclusive stale key once.
  clearCounts.clear();
  const slowMount = lifecycle.mount({ ...ctx, case: 'stale-slow' });
  await enteredSlow.promise;
  assert.equal((await lifecycle.mount({ ...ctx, case: 'live-winner' })).mounted, true);
  widgets.set('stale-only', 1);
  gateSlow.resolve();
  assert.equal((await slowMount).stale, true);
  assert.deepEqual([widgets.get(key), widgets.size, lifecycle.activeWidgets], ['live-epoch', 1, 1]);
  assert.equal(clearCounts.get('stale-only'), 1);

  await lifecycle.dispose();
  assert.deepEqual([widgets.size, lifecycle.activeWidgets, lifecycle.activeListeners, pi.bus.totalListeners()], [0, 0, 0, 0]);
});
