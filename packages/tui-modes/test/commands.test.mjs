import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG, RESERVED_SHORTCUTS } from '../src/config.mjs';
import { PRESET_NAMES } from '../src/presets.mjs';
import { createModRegistry } from '../src/registry.mjs';
import { createSessionStateStore, registerTuiModeCommands, resolveStateDir, sessionStatePath } from '../src/commands.mjs';

async function tempAgent(t) {
  const root = await mkdtemp(join(tmpdir(), 'tui-modes-commands-'));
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

async function harness(t, options = {}) {
  const { root, agentDir } = await tempAgent(t);
  const stateDir = resolveStateDir({ env: {}, agentDir });
  const stateStore = createSessionStateStore({ stateDir, sessionId: options.sessionId ?? 'session-1' });
  const pi = fakePi();
  const calls = { applyPreset: [], togglePanel: [], openOverlay: [], renderer: [], theme: [], notify: [] };
  let active = options.active ?? 'standard';
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    ...(options.config ?? {}),
    keybindings: { ...DEFAULT_CONFIG.keybindings, ...(options.keybindings ?? {}) },
  };
  const outcome = registerTuiModeCommands({
    pi,
    registry: createModRegistry(),
    config,
    stateStore,
    resolveActive: () => active,
    applyPreset: async (preset, apply) => { calls.applyPreset.push({ preset, options: apply }); active = preset; },
    togglePanel: async enabled => { calls.togglePanel.push(enabled); return options.toggleOutcome; },
    openOverlay: async () => { calls.openOverlay.push(true); },
    onRendererCommand: async value => { calls.renderer.push(value); return options.rendererOutcome; },
    onThemeCommand: async value => { calls.theme.push(value); return options.themeOutcome; },
    notify: (message, level) => { calls.notify.push({ message, level }); },
  });
  const run = (name, args, ctx = {}) => pi.commands.get(name).handler(args, ctx);
  return { root, agentDir, stateDir, stateStore, pi, calls, outcome, config, run, getActive: () => active };
}

test('resolveStateDir prefers env override, then agentDir, env agent dirs, and homedir without parent state', () => {
  const agentDir = join(tmpdir(), 'foo', 'pi-package', 'agent');
  const expected = join(resolve(agentDir), 'herdr-dashboard', 'state', 'tui-modes');
  assert.equal(resolveStateDir({ env: { OMO_TUI_MODES_STATE_DIR: 'rel/state' }, agentDir: '/ignored' }), resolve('rel/state'));
  assert.equal(resolveStateDir({ env: { OMO_TUI_MODES_STATE_DIR: '  ' }, agentDir }), expected);
  for (const key of ['OMO_CODING_AGENT_DIR', 'SENPI_CODING_AGENT_DIR', 'PI_CODING_AGENT_DIR']) {
    assert.equal(resolveStateDir({ env: { [key]: agentDir } }), expected, key);
  }
  assert.equal(resolveStateDir({ env: {} }), join(resolve(homedir(), '.omo', 'agent'), 'herdr-dashboard', 'state', 'tui-modes'));
  assert.ok(!expected.split(/[\\/]/).includes('..'));
  assert.match(sessionStatePath(expected, 'session-1'), /tui-modes-session-[0-9a-f]{16}\.json$/);
  assert.notEqual(sessionStatePath(expected, 'a'), sessionStatePath(expected, 'b'));
});

test('/tui-mode registers commands and persists set/next/prev/reload across the preset cycle', async t => {
  const h = await harness(t);
  assert.deepEqual(h.outcome.commands, ['tui-mode', 'dashboard']);
  assert.deepEqual(await h.run('tui-mode', 'set compact'), { ok: true, command: 'set', preset: 'compact' });
  assert.equal(h.calls.applyPreset.at(-1).preset, 'compact');
  assert.deepEqual(JSON.parse(await readFile(h.stateStore.path, 'utf8')), {
    version: 1, preset: 'compact', panelEnabled: null, renderer: null, theme: null,
  });
  const sequence = [];
  for (let index = 0; index < 6; index += 1) {
    const result = await h.run('tui-mode', 'next');
    assert.equal(result.ok, true);
    sequence.push(result.preset);
  }
  assert.deepEqual(sequence, ['standard', 'dashboard-summary', 'overlay', 'side-panel', 'minimal', 'compact']);
  assert.equal((await h.run('tui-mode', 'prev')).preset, 'minimal');
  assert.equal((await h.run('tui-mode', 'reload')).preset, 'minimal');
  assert.equal(h.calls.applyPreset.length, 9);
  assert.equal((await h.run('tui-mode', 'current')).preset, 'minimal');
  const listed = await h.run('tui-mode', 'list');
  assert.deepEqual(listed.presets, [...PRESET_NAMES]);
  assert.deepEqual(listed.presets, ['minimal', 'compact', 'standard', 'dashboard-summary', 'overlay', 'side-panel']);
});

test('invalid and malformed commands return usage and ok false without touching persisted state', async t => {
  const h = await harness(t);
  assert.equal((await h.run('tui-mode', 'set compact')).ok, true);
  const before = await readFile(h.stateStore.path, 'utf8');
  const invalidArgs = [
    'set bad', 'set', 'set compact extra', 'bogus', '', 'next extra', 'panel maybe',
    'renderer', 'renderer Bad Name', 'theme __proto__', { toString: () => 'set bad' }, null, 42,
  ];
  for (const args of invalidArgs) {
    const result = await h.run('tui-mode', args);
    assert.equal(result.ok, false, String(args));
    assert.match(result.usage, /Usage: \/tui-mode/);
  }
  assert.equal(await readFile(h.stateStore.path, 'utf8'), before);
  assert.equal(h.calls.notify.some(entry => entry.level === 'warning'), true);
  assert.equal(Object.prototype.polluted, undefined);
});

test('session state writes under agentDir herdr-dashboard/state/tui-modes without settings.json or ../../state', async t => {
  const h = await harness(t, { sessionId: 'session-20261214' });
  await h.run('tui-mode', 'set overlay');
  const files = await readdir(h.stateDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^tui-modes-session-[0-9a-f]{16}\.json$/);
  assert.equal(h.stateStore.path, join(h.agentDir, 'herdr-dashboard', 'state', 'tui-modes', files[0]));
  assert.equal(JSON.parse(await readFile(h.stateStore.path, 'utf8')).preset, 'overlay');
  await assert.rejects(access(join(h.root, 'state')));
  await assert.rejects(access(join(h.agentDir, 'settings.json')));
  await assert.rejects(access(join(h.agentDir, 'herdr-dashboard', 'settings.json')));
});

test('panel on/off toggles, persists explicit override, and passes overrides to applyPreset', async t => {
  const h = await harness(t);
  assert.deepEqual(await h.run('tui-mode', 'panel off'), { ok: true, command: 'panel', panelEnabled: false });
  assert.deepEqual(h.calls.togglePanel, [false]);
  assert.equal(JSON.parse(await readFile(h.stateStore.path, 'utf8')).panelEnabled, false);
  await h.run('tui-mode', 'set side-panel');
  assert.deepEqual(h.calls.applyPreset.at(-1), { preset: 'side-panel', options: { overrides: { panel: { enabled: false } } } });
  await h.run('tui-mode', 'panel on');
  assert.deepEqual(h.calls.togglePanel, [false, true]);
  assert.equal((await h.run('tui-mode', 'current')).panelEnabled, true);
  await h.run('tui-mode', 'next');
  assert.deepEqual(h.calls.applyPreset.at(-1), { preset: 'minimal', options: { overrides: { panel: { enabled: true } } } });
  const before = await readFile(h.stateStore.path, 'utf8');
  assert.equal((await h.run('tui-mode', 'panel sideways')).ok, false);
  assert.equal(await readFile(h.stateStore.path, 'utf8'), before);
  const rejected = await harness(t, { toggleOutcome: { ok: false } });
  assert.equal((await rejected.run('tui-mode', 'panel off')).ok, false);
  await assert.rejects(access(rejected.stateStore.path));
});

test('renderer and theme commands call handlers, persist, and keep state on rejection', async t => {
  const h = await harness(t);
  assert.deepEqual(await h.run('tui-mode', 'renderer Compact'), { ok: true, command: 'renderer', renderer: 'compact' });
  assert.deepEqual(await h.run('tui-mode', 'theme high-contrast'), { ok: true, command: 'theme', theme: 'high-contrast' });
  assert.deepEqual(h.calls.renderer, ['compact']);
  assert.deepEqual(h.calls.theme, ['high-contrast']);
  const file = JSON.parse(await readFile(h.stateStore.path, 'utf8'));
  assert.equal(file.renderer, 'compact');
  assert.equal(file.theme, 'high-contrast');
  for (const args of ['renderer bad name', 'theme -oops', 'renderer']) assert.equal((await h.run('tui-mode', args)).ok, false);
  assert.equal(JSON.parse(await readFile(h.stateStore.path, 'utf8')).theme, 'high-contrast');
  const rejected = await harness(t, { rendererOutcome: false, themeOutcome: { ok: false } });
  assert.equal((await rejected.run('tui-mode', 'renderer compact')).ok, false);
  assert.equal((await rejected.run('tui-mode', 'theme oled')).ok, false);
  await assert.rejects(access(rejected.stateStore.path));
  assert.deepEqual(rejected.calls.renderer, ['compact']);
  assert.deepEqual(rejected.calls.theme, ['oled']);
});

test('/dashboard opens overlay when empty and sets a preset when given an argument', async t => {
  const h = await harness(t);
  assert.deepEqual(await h.run('dashboard', ''), { ok: true, command: 'overlay', overlay: true });
  assert.equal(h.calls.openOverlay.length, 1);
  assert.equal(h.calls.applyPreset.length, 0);
  assert.deepEqual(await h.run('dashboard', 'compact'), { ok: true, command: 'set', preset: 'compact' });
  assert.equal(h.calls.applyPreset.at(-1).preset, 'compact');
  assert.equal(JSON.parse(await readFile(h.stateStore.path, 'utf8')).preset, 'compact');
  const before = await readFile(h.stateStore.path, 'utf8');
  assert.equal((await h.run('dashboard', 'createDashboardComposite')).ok, false);
  assert.equal((await h.run('dashboard', 'compact extra')).ok, false);
  assert.equal(await readFile(h.stateStore.path, 'utf8'), before);
});

test('shortcuts register defaults and filter reserved and duplicate bindings before registerShortcut', async t => {
  const h = await harness(t);
  assert.deepEqual(h.outcome.shortcuts.map(item => [item.action, item.shortcut, item.registered]), [
    ['cycle', 'alt+m', true], ['overlay', 'alt+g', true], ['panel', 'alt+o', true],
  ]);
  assert.deepEqual(h.pi.shortcuts.map(item => item.shortcut), ['alt+m', 'alt+g', 'alt+o']);
  assert.equal((await h.pi.shortcuts[0].handler({})).preset, 'dashboard-summary');
  assert.equal((await h.pi.shortcuts[2].handler({})).command, 'panel');
  assert.equal((await h.pi.shortcuts[1].handler({})).overlay, true);
  assert.equal(h.calls.openOverlay.length, 1);

  const reserved = await harness(t, { keybindings: { cycle: 'ctrl+o', overlay: 'Shift+Ctrl+D', panel: 'Alt+V' } });
  assert.equal(reserved.pi.shortcuts.length, 0);
  assert.deepEqual(reserved.outcome.shortcuts.map(item => item.reason), ['reserved', 'reserved', 'reserved']);
  assert.equal(reserved.calls.notify.filter(entry => entry.level === 'warning').length, 3);
  assert.equal(reserved.outcome.warnings.length, 3);
  await assert.rejects(access(reserved.stateStore.path));

  const mixed = await harness(t, { keybindings: { cycle: 'ctrl+o', overlay: 'alt+g', panel: 'alt+g' } });
  assert.deepEqual(mixed.pi.shortcuts.map(item => item.shortcut), ['alt+g']);
  assert.deepEqual(mixed.outcome.shortcuts.map(item => item.reason ?? 'registered'), ['reserved', 'registered', 'duplicate']);
  for (const shortcut of RESERVED_SHORTCUTS) {
    assert.ok(!mixed.pi.shortcuts.some(item => item.shortcut.toLowerCase() === shortcut));
  }
});

test('createSessionStateStore saves atomically, survives corrupt state, and cleans temp files on failure', async t => {
  const { root, agentDir } = await tempAgent(t);
  const stateDir = join(agentDir, 'herdr-dashboard', 'state', 'tui-modes');
  const store = createSessionStateStore({ stateDir, sessionId: 'atomic' });
  assert.equal(await store.load(), null);
  await store.save({ version: 1, preset: 'compact', panelEnabled: null, renderer: null, theme: null });
  const original = await readFile(store.path, 'utf8');
  assert.equal(JSON.parse(original).preset, 'compact');
  assert.equal((await readdir(stateDir)).length, 1);
  const failing = createSessionStateStore({
    stateDir, sessionId: 'atomic', fs: { rename: async () => { throw new Error('rename failed'); } },
  });
  await assert.rejects(failing.save({ version: 1, preset: 'overlay', panelEnabled: null, renderer: null, theme: null }), /rename failed/);
  assert.equal(await readFile(store.path, 'utf8'), original);
  const files = await readdir(stateDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^tui-modes-session-[0-9a-f]{16}\.json$/);
  await writeFile(store.path, '{corrupt');
  assert.equal(await store.load(), null);
  const h = await harness(t, { sessionId: 'stale' });
  await mkdir(h.stateDir, { recursive: true });
  await writeFile(h.stateStore.path, JSON.stringify({ version: 1, preset: 'bogus', panelEnabled: 'yes', renderer: 42 }));
  assert.equal((await h.run('tui-mode', 'set compact')).ok, true);
  assert.equal(JSON.parse(await readFile(h.stateStore.path, 'utf8')).preset, 'compact');
  await assert.rejects(access(join(root, 'state')));
});
