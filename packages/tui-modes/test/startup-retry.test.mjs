import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createComponentSurface } from '../../todo/src/native-host.mjs';
import tuiModes, {
  DEFAULT_STARTUP_MAX_RETRIES,
  DEFAULT_STARTUP_RETRY_DELAYS_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
} from '../extension.mjs';
import { createStartupRunner, resolveStartupPolicy } from '../src/startup-retry.mjs';

const entry = content => ({ type: 'custom', customType: 'senpi.todo-state', data: { todos: [{ content }] } });

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const scheduled = new Map();
  const delays = [];

  function setTimeout(fn, delayMs = 0) {
    const delay = Math.max(0, Number(delayMs) || 0);
    const id = nextId++;
    delays.push(delay);
    scheduled.set(id, { id, fn, fireAt: now + delay, delay });
    return id;
  }

  function clearTimeout(id) {
    scheduled.delete(id);
  }

  async function flushMicrotasks(turns = 12) {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  }

  async function advance(ms) {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const timer of scheduled.values()) {
        if (timer.fireAt <= target && (!earliest || timer.fireAt < earliest.fireAt ||
          (timer.fireAt === earliest.fireAt && timer.id < earliest.id))) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      scheduled.delete(earliest.id);
      now = earliest.fireAt;
      earliest.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  return {
    setTimeout,
    clearTimeout,
    advance,
    flushMicrotasks,
    get now() { return now; },
    get pendingCount() { return scheduled.size; },
    get recordedDelays() { return [...delays]; },
  };
}

class InteractiveMode {
  createExtensionUIContext() {
    return {
      setWidget: (key, factory, options) => {
        const map = options?.placement === 'belowEditor' ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
        const other = options?.placement === 'belowEditor' ? this.extensionWidgetsAbove : this.extensionWidgetsBelow;
        other.delete(key);
        if (factory === undefined) map.delete(key);
        else if (Array.isArray(factory)) map.set(key, { render: () => factory, invalidate() {} });
        else map.set(key, factory(this.ui));
      },
      setStatus: (key, text) => text === undefined ? this.status.delete(key) : this.status.set(key, text),
      notify: this.showExtensionNotify,
      custom: (factory, options) => new Promise(resolve => {
        this.modal = factory(this.ui, undefined, {}, () => { this.modal = undefined; resolve(); });
        options.onHandle({});
      }),
    };
  }
}

async function createFixture(t, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'modes-startup-'));
  const clock = createFakeClock();
  const host = createComponentSurface({ InteractiveMode });
  const screen = host.surface;
  screen.status = new Map();
  screen.ui.terminal = { columns: 140, rows: 28 };
  screen.ui.showOverlay = (component, settings) => {
    screen.panel = { component, settings };
    return { hide() { screen.panel = undefined; }, setHidden(value) { screen.panel.hidden = value; } };
  };
  const events = new EventEmitter();
  const hooks = new EventEmitter();
  const commands = new Map();
  const keys = new Map();
  const pi = {
    cwd,
    events,
    on(name, handler) { hooks.on(name, handler); },
    registerCommand(name, command) { commands.set(name, command.handler); },
    registerShortcut(name, shortcut) { keys.set(name, shortcut.handler); },
  };
  const manager = {
    getSessionId: () => 'sess-1',
    getLeafId: () => 'leaf-1',
    getBranch: async () => [entry('default-todo')],
  };
  const ctx = {
    hasUI: true,
    mode: 'tui',
    cwd,
    ui: host.ui,
    sessionManager: manager,
    isProjectTrusted: () => false,
  };
  const dispatch = async (type, fields) => {
    for (const handler of hooks.listeners(type)) await handler({ type, ...fields }, ctx);
  };
  const api = tuiModes(pi, {
    env: {},
    agentDir: cwd,
    host: {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    createQuotaPoller: () => ({ start() {}, refreshIfStale() {}, dispose() {} }),
    ...options,
  });
  t.after(async () => {
    await dispatch('session_shutdown');
    await rm(cwd, { recursive: true, force: true });
  });
  return {
    api,
    clock,
    events,
    hooks,
    ctx,
    manager,
    host,
    screen,
    dispatch,
    start: () => dispatch('session_start'),
    lines: () => host.nativeWidget('tui-modes-summary').render(140),
  };
}

test('delayed mount between 10s and 30s completes cleanly without timing out', async t => {
  assert.equal(DEFAULT_STARTUP_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_STARTUP_MAX_RETRIES, 2);
  assert.deepEqual(DEFAULT_STARTUP_RETRY_DELAYS_MS, [1_000, 3_000]);

  const f = await createFixture(t);
  const entered = Promise.withResolvers();
  const branch = Promise.withResolvers();
  let calls = 0;
  let capturedSignal = null;
  f.manager.getBranch = (_leaf, { signal }) => {
    calls += 1;
    capturedSignal = signal;
    entered.resolve();
    return branch.promise;
  };

  const ready = [];
  f.events.on('tui-modes:ready', payload => ready.push(payload));

  const starting = f.start();
  await entered.promise;
  assert.equal(f.api.activeTimers, 1);
  assert.equal(f.clock.pendingCount, 1);

  await f.clock.advance(10_500);
  assert.equal(capturedSignal.aborted, false);
  assert.equal(calls, 1);
  assert.deepEqual(f.host.notes, []);

  await f.clock.advance(19_499);
  assert.equal(capturedSignal.aborted, false);
  assert.equal(calls, 1);
  assert.equal(f.api.activeTimers, 1);

  branch.resolve([entry('slow-cold-boot-ok')]);
  await starting;

  assert.equal(calls, 1);
  assert.equal(ready.length, 1);
  assert.match(f.lines().join(''), /slow-cold-boot-ok/);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.clock.pendingCount, 0);
});

test('30s timeout aborts prior attempt and recovers automatically on bounded auto-remount retry', async t => {
  const f = await createFixture(t);
  const firstEntered = Promise.withResolvers();
  const firstPending = Promise.withResolvers();
  const secondMounted = Promise.withResolvers();
  const signals = [];
  let calls = 0;

  f.manager.getBranch = (_leaf, { signal }) => {
    calls += 1;
    signals.push(signal);
    if (calls === 1) {
      firstEntered.resolve();
      return firstPending.promise;
    }
    return [entry('recovered-by-auto-remount')];
  };
  f.events.on('tui-modes:ready', () => secondMounted.resolve());

  const starting = f.start();
  await firstEntered.promise;

  // Trigger 30s timeout on attempt 0
  await f.clock.advance(30_000);
  await starting;

  assert.equal(calls, 1);
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 1);
  assert.equal(f.clock.pendingCount, 1);

  // Stale promise resolving late must not paint stale content
  firstPending.resolve([entry('stale-timed-out-branch')]);
  await f.clock.flushMicrotasks();
  assert.equal(f.host.widgetCount(), 0);

  // Advance through first backoff (1000ms) -> attempt 1 mounts automatically
  await f.clock.advance(1_000);
  await secondMounted.promise;

  assert.equal(calls, 2);
  assert.match(f.lines().join(''), /recovered-by-auto-remount/);
  assert.doesNotMatch(f.lines().join(''), /stale-timed-out-branch/);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.clock.pendingCount, 0);
});

test('transient mount failure recovers on auto-remount retry without premature warning', async t => {
  const f = await createFixture(t);
  const recovered = Promise.withResolvers();
  let calls = 0;
  f.manager.getBranch = async () => {
    calls += 1;
    if (calls === 1) throw new Error('transient branch read error');
    return [entry('recovered-after-error')];
  };
  f.events.on('tui-modes:ready', () => recovered.resolve());

  await f.start();
  assert.equal(calls, 1);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 1);
  assert.equal(f.clock.pendingCount, 1);

  await f.clock.advance(1_000);
  await recovered.promise;

  assert.equal(calls, 2);
  assert.match(f.lines().join(''), /recovered-after-error/);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.clock.pendingCount, 0);
});

test('exhausting retry limit warns once and stops cleanly with zero timer or listener leaks', async t => {
  const f = await createFixture(t);
  const entered = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const signals = [];

  f.manager.getBranch = (_leaf, { signal }) => {
    const index = calls++;
    signals.push(signal);
    entered[index]?.resolve();
    return new Promise(() => {});
  };

  const starting = f.start();
  await entered[0].promise;
  await f.clock.advance(30_000);
  await starting;
  assert.equal(calls, 1);
  assert.deepEqual(f.host.notes, []);

  // Retry 1 fires after 1000ms backoff and times out at +30000ms
  await f.clock.advance(1_000);
  await entered[1].promise;
  assert.equal(calls, 2);
  await f.clock.advance(30_000);
  assert.deepEqual(f.host.notes, []);

  // Retry 2 (final) fires after 3000ms backoff and times out at +30000ms
  await f.clock.advance(3_000);
  await entered[2].promise;
  assert.equal(calls, 3);
  await f.clock.advance(30_000);

  assert.equal(signals.every(signal => signal.aborted), true);
  assert.equal(f.host.notes.length, 1);
  assert.equal(f.host.notes[0][1], 'warning');
  assert.match(f.host.notes[0][0], /timed out/i);
  assert.deepEqual(f.clock.recordedDelays, [30_000, 1_000, 30_000, 3_000, 30_000]);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.api.activeListeners, 0);
  assert.equal(f.clock.pendingCount, 0);
  assert.equal(f.host.widgetCount(), 0);
  assert.deepEqual(f.events.eventNames(), []);

  // No further attempts even after advancing clock
  await f.clock.advance(60_000);
  assert.equal(calls, 3);
});

test('session_shutdown during retry wait cancels immediately with zero timer or listener leaks', async t => {
  const f = await createFixture(t);
  const entered = Promise.withResolvers();
  let calls = 0;
  f.manager.getBranch = () => {
    calls += 1;
    entered.resolve();
    return new Promise(() => {});
  };

  const starting = f.start();
  await entered.promise;
  await f.clock.advance(30_000);
  await starting;

  assert.equal(f.api.activeTimers, 1);
  assert.equal(f.clock.pendingCount, 1);

  await f.dispatch('session_shutdown');

  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.api.activeListeners, 0);
  assert.equal(f.clock.pendingCount, 0);
  assert.deepEqual(f.events.eventNames(), []);
  assert.deepEqual(f.host.notes, []);

  await f.clock.advance(60_000);
  assert.equal(calls, 1);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.api.activeListeners, 0);
});

for (const nextEvent of ['session_start', 'session_tree']) {
  test(`new ${nextEvent} during retry wait cancels stale retry and mounts cleanly with zero leaks`, async t => {
    const f = await createFixture(t);
    const firstEntered = Promise.withResolvers();
    let calls = 0;
    f.manager.getBranch = () => {
      calls += 1;
      if (calls === 1) {
        firstEntered.resolve();
        return new Promise(() => {});
      }
      return [entry(`fresh-${nextEvent}`)];
    };

    const starting = f.start();
    await firstEntered.promise;
    await f.clock.advance(30_000);
    await starting;
    assert.equal(f.api.activeTimers, 1);
    assert.equal(f.clock.pendingCount, 1);

    await f.dispatch(nextEvent);

    assert.equal(calls, 2);
    assert.match(f.lines().join(''), new RegExp(`fresh-${nextEvent}`));
    assert.equal(f.api.activeTimers, 0);
    assert.equal(f.clock.pendingCount, 0);
    assert.deepEqual(f.host.notes, []);

    // Advancing past the old backoff must not trigger any stale retry
    await f.clock.advance(60_000);
    assert.equal(calls, 2);

    await f.dispatch('session_shutdown');
    assert.equal(f.api.activeTimers, 0);
    assert.equal(f.api.activeListeners, 0);
    assert.equal(f.clock.pendingCount, 0);
  });
}

test('quotaPoller.start() is deferred until after initial source.start() completes', async t => {
  let quotaStarted = 0;
  let quotaDisposed = 0;
  const f = await createFixture(t, {
    createQuotaPoller: () => ({
      start() { quotaStarted += 1; },
      refreshIfStale() {},
      dispose() { quotaDisposed += 1; },
    }),
  });
  const entered = Promise.withResolvers();
  const branch = Promise.withResolvers();
  f.manager.getBranch = () => {
    entered.resolve();
    return branch.promise;
  };

  const starting = f.start();
  await entered.promise;
  assert.equal(quotaStarted, 0);

  branch.resolve([entry('first-paint-before-quota')]);
  await starting;
  assert.equal(quotaStarted, 1);

  await f.dispatch('session_shutdown');
  assert.equal(quotaDisposed, 1);
});

test('ready listener throw in onMounted rolls back owner/widgets and recovers on retry with zero unhandled rejections', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const f = await createFixture(t);
  let readyCalls = 0;
  const recovered = Promise.withResolvers();
  f.events.on('tui-modes:ready', () => {
    readyCalls += 1;
    if (readyCalls === 1) throw new Error('ready listener boom');
    recovered.resolve();
  });

  await f.start();
  assert.equal(readyCalls, 1);
  assert.equal(f.host.widgetCount(), 0);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 1);
  assert.equal(f.clock.pendingCount, 1);

  await f.clock.advance(1_000);
  await recovered.promise;
  assert.equal(readyCalls, 2);
  assert.match(f.lines().join(''), /default-todo/);
  assert.deepEqual(f.host.notes, []);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.clock.pendingCount, 0);
  assert.deepEqual(unhandled, []);
});

test('persistent ready listener throw exhausts retries with single warning and zero leaks', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const f = await createFixture(t);
  const attempts = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const warned = Promise.withResolvers();
  const baseNotify = f.ctx.ui.notify;
  f.ctx.ui.notify = (msg, level) => {
    baseNotify(msg, level);
    warned.resolve();
  };
  let readyCalls = 0;
  f.events.on('tui-modes:ready', () => {
    const idx = readyCalls++;
    attempts[idx]?.resolve();
    throw new Error('persistent ready failure');
  });

  await f.start();
  await attempts[0].promise;
  assert.equal(readyCalls, 1);
  assert.equal(f.host.widgetCount(), 0);
  assert.deepEqual(f.host.notes, []);

  await f.clock.advance(1_000);
  await attempts[1].promise;
  await f.clock.flushMicrotasks();
  assert.equal(readyCalls, 2);
  assert.deepEqual(f.host.notes, []);

  await f.clock.advance(3_000);
  await attempts[2].promise;
  await warned.promise;
  await f.clock.flushMicrotasks();
  assert.equal(readyCalls, 3);
  assert.equal(f.host.notes.length, 1);
  assert.equal(f.host.notes[0][1], 'warning');
  assert.match(f.host.notes[0][0], /persistent ready failure/);
  assert.equal(f.api.activeTimers, 0);
  assert.equal(f.api.activeListeners, 0);
  assert.equal(f.clock.pendingCount, 0);
  assert.equal(f.host.widgetCount(), 0);
  assert.deepEqual(f.events.eventNames(), ['tui-modes:ready']);
  assert.deepEqual(unhandled, []);
});

test('startup runner handles executeAttempt rejection, exhaustion, and cancel-before-prepare cleanly', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // 1. Transient executeAttempt throw recovers on retry
  const clock1 = createFakeClock();
  let calls1 = 0;
  let mounted1 = 0;
  let exhausted1 = 0;
  const runner1 = createStartupRunner({
    policy: resolveStartupPolicy({
      startupTimeoutMs: 30_000,
      startupMaxRetries: 2,
      startupRetryDelaysMs: [500, 1_000],
      setTimeout: clock1.setTimeout,
      clearTimeout: clock1.clearTimeout,
    }),
    async executeAttempt() {
      calls1 += 1;
      if (calls1 === 1) throw new Error('prepare failed once');
      return {
        live: { activeTimers: 0, activeListeners: 0 },
        mount: async () => ({ mounted: true }),
        dispose: async () => {},
        onMounted: () => { mounted1 += 1; },
      };
    },
    onExhausted: () => { exhausted1 += 1; },
  });
  await runner1.run({ isCurrent: () => true, context: {} });
  assert.equal(calls1, 1);
  assert.equal(mounted1, 0);
  assert.equal(runner1.activeTimers, 1);
  await clock1.advance(500);
  assert.equal(calls1, 2);
  assert.equal(mounted1, 1);
  assert.equal(exhausted1, 0);
  assert.equal(runner1.activeTimers, 0);

  // 2. Cancel while executeAttempt is pending disposes late handle with zero leaks
  const clock2 = createFakeClock();
  const pendingPrepare = Promise.withResolvers();
  let activeEpoch = true;
  let lateDisposed = 0;
  let exhausted2 = 0;
  const runner2 = createStartupRunner({
    policy: resolveStartupPolicy({
      setTimeout: clock2.setTimeout,
      clearTimeout: clock2.clearTimeout,
    }),
    executeAttempt: () => pendingPrepare.promise,
    onExhausted: () => { exhausted2 += 1; },
  });
  const pendingRun = runner2.run({ isCurrent: () => activeEpoch, context: {} });
  activeEpoch = false;
  await runner2.cancel();
  pendingPrepare.resolve({
    live: { activeTimers: 0, activeListeners: 0 },
    mount: async () => ({ mounted: true }),
    dispose: async () => { lateDisposed += 1; },
  });
  await pendingRun;
  assert.equal(lateDisposed, 1);
  assert.equal(exhausted2, 0);
  assert.equal(runner2.activeTimers, 0);
  assert.equal(clock2.pendingCount, 0);

  // 3. Persistent executeAttempt rejection exhausts cleanly without unhandled rejection
  const clock3 = createFakeClock();
  const exhaustedOutcomes = [];
  const runner3 = createStartupRunner({
    policy: resolveStartupPolicy({
      startupMaxRetries: 1,
      startupRetryDelaysMs: [250],
      setTimeout: clock3.setTimeout,
      clearTimeout: clock3.clearTimeout,
    }),
    async executeAttempt() { throw new Error('always prepare fail'); },
    onExhausted: outcome => { exhaustedOutcomes.push(outcome); },
  });
  await runner3.run({ isCurrent: () => true, context: {} });
  assert.equal(exhaustedOutcomes.length, 0);
  assert.equal(runner3.activeTimers, 1);
  await clock3.advance(250);
  assert.equal(exhaustedOutcomes.length, 1);
  assert.equal(exhaustedOutcomes[0].status, 'rejected');
  assert.equal(runner3.activeTimers, 0);
  assert.equal(clock3.pendingCount, 0);
  assert.deepEqual(unhandled, []);
});

test('cancel during pending mount disposes attempt strictly once, shares disposal promise, and leaves next attempt intact', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const clock = createFakeClock();
  const mount1 = Promise.withResolvers();
  const dispose1Gate = Promise.withResolvers();
  const mount2 = Promise.withResolvers();
  let epoch = 1;
  let attemptCount = 0;
  let dispose1Calls = 0;
  let dispose2Calls = 0;
  let mounted2 = 0;
  let exhausted = 0;
  const live1 = { activeTimers: 1, activeListeners: 2 };
  const live2 = { activeTimers: 0, activeListeners: 1 };

  const runner = createStartupRunner({
    policy: resolveStartupPolicy({
      startupTimeoutMs: 30_000,
      startupMaxRetries: 2,
      startupRetryDelaysMs: [1_000, 3_000],
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    }),
    async executeAttempt() {
      attemptCount += 1;
      if (attemptCount === 1) {
        return {
          live: live1,
          mount: () => mount1.promise,
          async dispose() {
            dispose1Calls += 1;
            await dispose1Gate.promise;
            live1.activeTimers = 0;
            live1.activeListeners = 0;
          },
        };
      }
      return {
        live: live2,
        mount: () => mount2.promise,
        async dispose() {
          dispose2Calls += 1;
          live2.activeTimers = 0;
          live2.activeListeners = 0;
        },
        onMounted() { mounted2 += 1; },
      };
    },
    onExhausted: () => { exhausted += 1; },
  });

  // Start epoch 1; mount1 stays pending while deadline timer is armed
  const run1 = runner.run({ isCurrent: () => epoch === 1, context: { id: 1 } });
  await clock.flushMicrotasks();
  assert.equal(attemptCount, 1);
  assert.equal(runner.activeTimers, 2); // live1(1) + deadline(1)
  assert.equal(runner.activeListeners, 2);

  // Cancel epoch 1 (simulating session_shutdown / new session_start)
  epoch = 2;
  const cancel1 = runner.cancel();
  assert.equal(clock.pendingCount, 0);

  // Start epoch 2 concurrently while epoch 1's disposal promise is still pending
  const run2 = runner.run({ isCurrent: () => epoch === 2, context: { id: 2 } });
  await clock.flushMicrotasks();
  assert.equal(attemptCount, 2);
  assert.equal(dispose1Calls, 1);
  assert.equal(dispose2Calls, 0);

  // Settle shared disposal promise and resolve epoch 1's stale mount deferred late
  let run1Settled = false;
  void run1.then(() => { run1Settled = true; });
  await clock.flushMicrotasks();
  assert.equal(run1Settled, false); // run1 is awaiting the same disposal promise

  dispose1Gate.resolve();
  await cancel1;
  await run1;
  assert.equal(run1Settled, true);

  mount1.resolve({ mounted: true });
  await clock.flushMicrotasks();
  assert.equal(dispose1Calls, 1); // Strictly once — no double-dispose
  assert.equal(dispose2Calls, 0); // New attempt unaffected

  // Epoch 2 completes cleanly
  mount2.resolve({ mounted: true });
  await run2;
  assert.equal(mounted2, 1);
  assert.equal(dispose1Calls, 1);
  assert.equal(dispose2Calls, 0);
  assert.equal(runner.activeTimers, 0);
  assert.equal(runner.activeListeners, 1);

  // Final cancel disposes epoch 2 strictly once and leaves 0 timers/listeners
  await runner.cancel();
  assert.equal(dispose2Calls, 1);
  assert.equal(runner.activeTimers, 0);
  assert.equal(runner.activeListeners, 0);
  assert.equal(clock.pendingCount, 0);
  assert.equal(exhausted, 0);
  assert.deepEqual(unhandled, []);
});

test('prepareAttempt failure restores widgetSuppression and throwing onExhausted notify still runs stop() without unhandled rejections', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // 1. Transient throw in catalog.attach restores ctx.ui.setWidget before retry and recovers cleanly
  const f1 = await createFixture(t, { startupMaxRetries: 2, startupRetryDelaysMs: [500, 1_000] });
  const origSetWidget1 = f1.ctx.ui.setWidget;
  const origNotify1 = f1.ctx.ui.notify;
  const recovered1 = Promise.withResolvers();
  let notifyThrows = 0;
  f1.ctx.ui.notify = (msg, level) => {
    notifyThrows += 1;
    if (notifyThrows === 1) throw new Error('notify failed during prepare');
    return origNotify1(msg, level);
  };
  f1.events.on('tui-modes:ready', () => recovered1.resolve());
  // Queue a pending mod warning so catalog.attach(attemptNotify) invokes ctx.ui.notify synchronously
  f1.events.emit('tui-modes:register', { invalid: true });

  await f1.start();
  assert.equal(notifyThrows, 1);
  assert.equal(f1.ctx.ui.setWidget, origSetWidget1); // Suppression rolled back on prepare failure
  assert.equal(f1.api.activeTimers, 1);
  assert.equal(f1.clock.pendingCount, 1);

  await f1.clock.advance(500);
  await recovered1.promise;
  assert.match(f1.lines().join(''), /default-todo/);
  assert.equal(f1.api.activeTimers, 0);
  assert.equal(f1.clock.pendingCount, 0);

  // 2. Persistent failure + throwing ctx.ui.notify on exhaustion still executes stop() in finally
  const f2 = await createFixture(t, { startupMaxRetries: 1, startupRetryDelaysMs: [250] });
  const origSetWidget2 = f2.ctx.ui.setWidget;
  const stopped2 = Promise.withResolvers();
  const onRemove = () => {
    const remaining = f2.events.eventNames().filter(name => name !== 'removeListener');
    if (remaining.length === 0) {
      f2.events.off('removeListener', onRemove);
      stopped2.resolve();
    }
  };
  f2.events.on('removeListener', onRemove);
  let exhaustNotifyAttempts = 0;
  f2.ctx.ui.notify = () => {
    exhaustNotifyAttempts += 1;
    throw new Error('broken ui notify');
  };
  f2.manager.getBranch = async () => { throw new Error('persistent branch fail'); };
  f2.events.emit('tui-modes:register', { invalid: true });

  await f2.start();
  assert.equal(f2.ctx.ui.setWidget, origSetWidget2);
  assert.equal(f2.api.activeTimers, 1);

  await f2.clock.advance(250);
  await stopped2.promise;
  await f2.clock.flushMicrotasks();
  assert.ok(exhaustNotifyAttempts >= 2);
  assert.equal(f2.ctx.ui.setWidget, origSetWidget2);
  assert.equal(f2.api.activeTimers, 0);
  assert.equal(f2.api.activeListeners, 0);
  assert.equal(f2.clock.pendingCount, 0);
  assert.deepEqual(f2.events.eventNames(), []);

  // 3. Rejecting onExhausted inside runner retry callback does not emit unhandledRejection
  const clock3 = createFakeClock();
  let exhausted3 = 0;
  const runner3 = createStartupRunner({
    policy: resolveStartupPolicy({
      startupMaxRetries: 1,
      startupRetryDelaysMs: [100],
      setTimeout: clock3.setTimeout,
      clearTimeout: clock3.clearTimeout,
    }),
    async executeAttempt() { throw new Error('retry fail'); },
    async onExhausted() {
      exhausted3 += 1;
      throw new Error('onExhausted exploded');
    },
  });
  await runner3.run({ isCurrent: () => true, context: {} });
  await clock3.advance(100);
  await clock3.flushMicrotasks();
  assert.equal(exhausted3, 1);
  assert.equal(runner3.activeTimers, 0);
  assert.equal(clock3.pendingCount, 0);
  assert.deepEqual(unhandled, []);
});
