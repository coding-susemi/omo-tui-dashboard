import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import dashboard from '../dist/extension.mjs';
import { createComponentSurface } from '../packages/todo/src/native-host.mjs';

const backend = 'OMO_DASHBOARD_BACKEND';
const stateKeys = ['OMO_HERDR_TODO_STATE_DIR', 'OMO_HERDR_DAG_STATE_DIR', 'OMO_HERDR_COORDINATION_STATE_DIR'];

function fixture(t) {
  const saved = new Map([backend, ...stateKeys].map(key => [key, process.env[key]]));
  for (const key of saved.keys()) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const commands = [];
  const events = [];
  const pi = {
    registerShortcut() {},
    registerCommand(name) { commands.push(name); },
    on(name) { events.push(name); },
  };
  return { pi, commands, events };
}

test('shortcut-capable hosts take the TUI path before legacy setup', t => {
  const { pi, commands, events } = fixture(t);
  dashboard(pi);
  assert.deepEqual(commands, ['tui-mode', 'dashboard']);
  assert.deepEqual(events.sort(), ['agent_end', 'session_compact', 'session_shutdown', 'session_start',
    'session_tree', 'tool_result', 'turn_end', 'ui_prompt_end', 'ui_prompt_start']);
  assert.deepEqual(stateKeys.map(key => process.env[key]), [undefined, undefined, undefined]);
});

for (const [condition, selector, shortcut, options] of [
  ['explicit Herdr backend', 'herdr', true, {}],
  ['no registerShortcut function', undefined, false, {}],
  ...['todo', 'dag', 'coordination'].map(key => [`${key} options`, undefined, true, { [key]: {} }]),
]) {
  test(`uses the legacy dashboard with ${condition}`, t => {
    const { pi, commands } = fixture(t);
    if (selector !== undefined) process.env[backend] = selector;
    if (!shortcut) delete pi.registerShortcut;

    const legacy = dashboard(pi, options);
    try {
      assert.deepEqual(commands, ['dashboard']);
    } finally {
      legacy?.unsubscribe();
    }
  });
}

async function copyPackage(t, files) {
  const copy = await mkdtemp(join(tmpdir(), 'dashboard-invalid-tui-'));
  t.after(() => rm(copy, { recursive: true, force: true }));
  for (const file of files) {
    await cp(new URL(`../${file}`, import.meta.url), join(copy, file), { recursive: true });
  }
  return copy;
}

function runNode(cwd, ...args) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  return result;
}

test('a broken TUI artifact cannot claim a fresh install or replace a working generation', async t => {
  const copy = await copyPackage(t, ['dist', 'bin']);
  const agent = join(copy, 'agent');
  const container = join(agent, 'herdr-dashboard/integration');
  const wrapper = join(agent, 'extensions/omo-herdr-dashboard.js');
  const pointer = join(container, 'current.json');
  const install = () => runNode(copy, 'bin/omo-herdr-dashboard.mjs', 'install', '--agent-dir', agent, '--lang', 'ko');
  const entry = join(copy, 'dist/tui-modes/extension.mjs');
  const validEntry = await readFile(entry);
  await writeFile(entry, 'export const = ;\n');

  const fresh = install();
  assert.equal(fresh.status, 1, fresh.stderr || fresh.stdout);
  assert.equal(fresh.stdout, '');
  assert.match(fresh.stderr, /SyntaxError: Unexpected token/);
  await assert.rejects(readFile(wrapper), { code: 'ENOENT' });
  await assert.rejects(readFile(pointer), { code: 'ENOENT' });

  await writeFile(entry, validEntry);
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  const firstGeneration = JSON.parse(first.stdout).integration;
  const wrapperBefore = await readFile(wrapper);
  const pointerBefore = await readFile(pointer);
  const entries = (await readdir(container)).sort();

  // This valid syntax is in an unreferenced module; checking just the root
  // import or running node --check on the file would both miss the defect.
  const detached = join(copy, 'dist/tui-modes/src/unlinked-probe.mjs');
  await writeFile(detached, 'import "./absent-probe-dependency.mjs";\n');
  const upgrade = install();
  assert.equal(upgrade.status, 1, upgrade.stderr || upgrade.stdout);
  assert.equal(upgrade.stdout, '');
  assert.match(upgrade.stderr, /ERR_MODULE_NOT_FOUND/);
  assert.match(upgrade.stderr, /absent-probe-dependency\.mjs/);
  assert.deepEqual(await readFile(wrapper), wrapperBefore);
  assert.deepEqual(await readFile(pointer), pointerBefore);
  assert.deepEqual((await readdir(container)).sort(), entries);
  const running = runNode(copy, wrapper);
  assert.equal(running.status, 0, running.stderr);

  await rm(detached);
  const retry = install();
  assert.equal(retry.status, 0, retry.stderr);
  const retried = JSON.parse(retry.stdout);
  assert.equal(retried.backup, firstGeneration);
  assert.notEqual(retried.integration, firstGeneration);
  const switched = runNode(copy, wrapper);
  assert.equal(switched.status, 0, switched.stderr);
});

test('package verification loads the packed entry and rejects a broken static dependency', async t => {
  const copy = await copyPackage(t, ['dist', 'bin', 'package.json', 'scripts/verify-package.mjs',
    ...['todo', 'dag', 'coordination', 'tui-modes'].flatMap(component =>
      ['extension.mjs', 'src'].map(file => `packages/${component}/${file}`))]);
  for (const file of ['dist/tui-modes/extension.mjs', 'packages/tui-modes/extension.mjs']) {
    await writeFile(join(copy, file), 'export const = ;\n');
  }

  const result = runNode(copy, 'scripts/verify-package.mjs');
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /consumer\/node_modules\/omo-tui-dashboard\/dist\/tui-modes\/extension\.mjs/);
  assert.match(result.stderr, /SyntaxError: Unexpected token/);
});

test('built root dashboard forwards 30s startup timeout and auto-remount retry to tui-modes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dashboard-root-retry-'));
  let now = 0, nextId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, { id, fn, fireAt: now + Math.max(0, Number(ms) || 0) });
    return id;
  };
  const fakeClearTimeout = id => { timers.delete(id); };
  const advance = async ms => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const item of timers.values()) {
        if (item.fireAt <= target && (!next || item.fireAt < next.fireAt || (item.fireAt === next.fireAt && item.id < next.id))) {
          next = item;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.fireAt;
      next.fn();
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
    now = target;
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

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
        setStatus: () => {},
        notify: this.showExtensionNotify,
      };
    }
  }

  const host = createComponentSurface({ InteractiveMode });
  host.surface.ui.terminal = { columns: 140, rows: 28 };
  const events = new EventEmitter();
  const hooks = new EventEmitter();
  const pi = {
    cwd,
    events,
    on(name, handler) { hooks.on(name, handler); },
    registerCommand() {},
    registerShortcut() {},
  };
  const entered = Promise.withResolvers();
  const recovered = Promise.withResolvers();
  let calls = 0;
  const ctx = {
    hasUI: true,
    mode: 'tui',
    cwd,
    ui: host.ui,
    isProjectTrusted: () => false,
    sessionManager: {
      getSessionId: () => 'root-sess',
      getLeafId: () => 'root-leaf',
      getBranch: (_leaf, { signal }) => {
        calls += 1;
        if (calls === 1) {
          entered.resolve(signal);
          return new Promise(() => {});
        }
        return [{ type: 'custom', customType: 'senpi.todo-state', data: { todos: [{ content: 'root-remounted' }] } }];
      },
    },
  };
  events.on('tui-modes:ready', () => recovered.resolve());

  const savedBackend = process.env.OMO_DASHBOARD_BACKEND;
  delete process.env.OMO_DASHBOARD_BACKEND;
  const api = dashboard(pi, {
    env: {},
    agentDir: cwd,
    host: {},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    createQuotaPoller: () => ({ start() {}, refreshIfStale() {}, dispose() {} }),
  });
  t.after(async () => {
    for (const h of hooks.listeners('session_shutdown')) await h({ type: 'session_shutdown' }, ctx);
    if (savedBackend === undefined) delete process.env.OMO_DASHBOARD_BACKEND;
    else process.env.OMO_DASHBOARD_BACKEND = savedBackend;
    await rm(cwd, { recursive: true, force: true });
  });

  const starting = Promise.all(hooks.listeners('session_start').map(h => h({ type: 'session_start' }, ctx)));
  const firstSignal = await entered.promise;
  await advance(15_000);
  assert.equal(firstSignal.aborted, false);
  await advance(15_000);
  await starting;
  assert.equal(firstSignal.aborted, true);
  assert.equal(api.activeTimers, 1);

  await advance(1_000);
  await recovered.promise;
  assert.equal(calls, 2);
  assert.match(host.nativeWidget('tui-modes-summary').render(140).join(''), /root-remounted/);
  assert.deepEqual(host.notes, []);
  assert.equal(api.activeTimers, 0);
  assert.equal(timers.size, 0);
});
