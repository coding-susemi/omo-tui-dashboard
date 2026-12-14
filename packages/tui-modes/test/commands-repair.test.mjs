import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { createModRegistry } from '../src/registry.mjs';
import {
  createSessionStateStore, registerTuiModeCommands, resolveStateDir, sessionStatePath,
} from '../src/commands.mjs';

const ENV_KEYS = ['SENPI_CODING_AGENT_DIR', 'OMO_CODING_AGENT_DIR', 'PI_CODING_AGENT_DIR', 'OMO_TUI_MODES_STATE_DIR'];

async function tempAgent(t) {
  const root = await mkdtemp(join(tmpdir(), 'tui-modes-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, 'pi-package', 'agent');
  await mkdir(agentDir, { recursive: true });
  return { root, agentDir };
}

function fakePi() {
  const commands = new Map();
  const shortcuts = [];
  return {
    commands,
    shortcuts,
    registerCommand: (name, options) => { commands.set(name, options); },
    registerShortcut: (shortcut, options) => { shortcuts.push({ shortcut, ...options }); },
  };
}

async function agentHarness(t, options = {}) {
  const { root, agentDir } = await tempAgent(t);
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  delete process.env.OMO_TUI_MODES_STATE_DIR;
  delete process.env.OMO_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  process.env.SENPI_CODING_AGENT_DIR = agentDir;
  const stateDir = resolveStateDir({ env: {}, agentDir });
  const pi = fakePi();
  const notes = [];
  const calls = { applyPreset: [], togglePanel: [], openOverlay: [] };
  const config = { ...structuredClone(DEFAULT_CONFIG), ...(options.config ?? {}) };
  const resolve = (value, ...args) => (typeof value === 'function' ? value(...args) : value);
  registerTuiModeCommands({
    pi,
    registry: createModRegistry(),
    config,
    ...(options.resolveActive ? { resolveActive: options.resolveActive } : {}),
    ...(options.noApply ? {} : {
      applyPreset: async (preset, apply) => {
        calls.applyPreset.push({ preset, options: apply });
        return resolve(options.applyOutcome, preset, apply);
      },
    }),
    ...(options.noToggle ? {} : {
      togglePanel: async (enabled, ctx) => {
        calls.togglePanel.push({ enabled, ctx });
        return resolve(options.toggleOutcome, enabled, ctx);
      },
    }),
    ...(options.noOverlay ? {} : {
      openOverlay: async ctx => {
        calls.openOverlay.push(ctx);
        return resolve(options.overlayOutcome, ctx);
      },
    }),
    onRendererCommand: async () => ({ ok: true }),
    onThemeCommand: async () => ({ ok: true }),
    notify: (message, level) => notes.push({ message, level }),
  });
  const ctx = id => ({ sessionManager: { getSessionId: () => id } });
  const run = (args, id = 'A', name = 'tui-mode') => pi.commands.get(name).handler(args, ctx(id));
  const press = async (key, ctxValue = ctx('A')) => {
    const entry = pi.shortcuts.find(item => item.shortcut === key);
    assert.ok(entry, `shortcut ${key} registered`);
    return entry.handler(ctxValue);
  };
  const statePath = id => sessionStatePath(stateDir, id);
  const readState = async id => JSON.parse(await readFile(statePath(id), 'utf8'));
  return { root, agentDir, stateDir, pi, notes, calls, run, press, statePath, readState };
}

test('without resolveActive saved session preset beats config and real per-session stores isolate', async t => {
  const h = await agentHarness(t, { config: { preset: 'overlay' } });
  assert.equal((await h.run('set compact', 'A')).ok, true);
  assert.equal((await h.readState('A')).preset, 'compact');
  assert.equal((await h.run('current', 'A')).preset, 'compact');
  assert.equal((await h.run('next', 'A')).preset, 'standard');
  assert.equal((await h.run('set minimal', 'B')).ok, true);
  assert.equal((await h.run('current', 'B')).preset, 'minimal');
  const currentA = await h.run('current', 'A');
  assert.equal(currentA.preset, 'standard');
  assert.equal((await h.run('current', 'C')).preset, 'overlay');
  const files = await readdir(h.stateDir);
  assert.equal(files.length, 2);
  assert.ok(files.includes(sessionStatePath(h.stateDir, 'A').split(/[\\/]/).at(-1)));
  assert.ok(files.includes(sessionStatePath(h.stateDir, 'B').split(/[\\/]/).at(-1)));
  await assert.rejects(access(sessionStatePath(h.stateDir, 'default')));
  await assert.rejects(access(h.statePath('C')));
});

test('effective panel enabled covers explicit config on, side-panel default, and session overrides; alt+o forwards ctx', async t => {
  const h = await agentHarness(t, { config: { panel: { enabled: true, minColumns: 120 } } });
  assert.equal((await h.run('current', 'D')).panelEnabled, true);
  const ctxD = { sessionManager: { getSessionId: () => 'D' } };
  const toggled = await h.press('alt+o', ctxD);
  assert.equal(toggled.ok, true);
  assert.equal(toggled.panelEnabled, false);
  assert.deepEqual(h.calls.togglePanel.map(call => call.enabled), [false]);
  assert.equal(h.calls.togglePanel[0].ctx, ctxD);
  assert.equal((await h.readState('D')).panelEnabled, false);
  assert.equal((await h.run('current', 'D')).panelEnabled, false);
  await assert.rejects(access(sessionStatePath(h.stateDir, 'default')));

  const side = await agentHarness(t, {});
  assert.equal((await side.run('current', 'T')).panelEnabled, false);
  assert.equal((await side.run('set side-panel', 'S')).ok, true);
  assert.equal((await side.run('current', 'S')).panelEnabled, true);
  assert.equal((await side.run('panel off', 'S')).ok, true);
  assert.equal((await side.run('current', 'S')).panelEnabled, false);
  await side.run('set side-panel', 'S');
  assert.equal((await side.run('current', 'S')).panelEnabled, false);
  assert.equal((await side.run('panel on', 'S')).ok, true);
  assert.equal((await side.run('current', 'S')).panelEnabled, true);
});

test('rejected false or {ok:false} callbacks never save or announce success', async t => {
  for (const rejection of [false, { ok: false }]) {
    const h = await agentHarness(t, { noToggle: true, applyOutcome: rejection, overlayOutcome: rejection });
    const store = createSessionStateStore({ stateDir: h.stateDir, sessionId: 'B' });
    await store.save({ version: 1, preset: 'minimal', panelEnabled: null, renderer: null, theme: null });
    const before = await readFile(store.path, 'utf8');
    const attempts = [
      ['set compact', 'B', 'tui-mode'],
      ['next', 'B', 'tui-mode'],
      ['reload', 'B', 'tui-mode'],
      ['panel off', 'B', 'tui-mode'],
      ['', 'B', 'dashboard'],
      ['overlay', 'B', 'dashboard'],
    ];
    for (const [args, id, name] of attempts) {
      const result = await h.run(args, id, name);
      assert.equal(result.ok, false, `${JSON.stringify(rejection)} ${name} ${args}`);
    }
    assert.equal(await readFile(store.path, 'utf8'), before);
    assert.equal(h.notes.some(note => note.level === 'info'), false);
    assert.equal(h.notes.some(note => /was rejected/.test(note.message)), true);

    const overlayFallback = await agentHarness(t, { noOverlay: true, applyOutcome: rejection });
    assert.equal((await overlayFallback.run('', 'O', 'dashboard')).ok, false);
    await assert.rejects(access(overlayFallback.statePath('O')));
    assert.equal(overlayFallback.notes.some(note => note.level === 'info'), false);
  }

  const toggleReject = await agentHarness(t, { toggleOutcome: false });
  assert.equal((await toggleReject.run('panel off', 'T')).ok, false);
  await assert.rejects(access(toggleReject.statePath('T')));
  assert.equal(toggleReject.notes.some(note => note.level === 'info'), false);
});

test('overlay fallback applies overlay preset when openOverlay is absent', async t => {
  const h = await agentHarness(t, { noOverlay: true });
  assert.deepEqual(await h.run('', 'O', 'dashboard'), { ok: true, command: 'overlay', overlay: true });
  assert.deepEqual(h.calls.applyPreset.at(-1), { preset: 'overlay', options: undefined });
  assert.equal((await h.readState('O')).preset, 'overlay');
  assert.equal(h.notes.some(note => note.level === 'info' && /Dashboard overlay opened/.test(note.message)), true);
});
