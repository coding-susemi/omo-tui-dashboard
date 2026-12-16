import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createComponentSurface } from '../../todo/src/native-host.mjs';
import tuiModes from '../extension.mjs';

const entry = content => ({ type: 'custom', customType: 'senpi.todo-state', data: { todos: [{ content }] } });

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

async function fixture(t, options = {}, extension = tuiModes) {
  const cwd = await mkdtemp(join(tmpdir(), 'modes-host-'));
  const host = createComponentSurface({ InteractiveMode });
  const screen = host.surface;
  screen.status = new Map();
  screen.ui.terminal = { columns: 140, rows: 28 };
  screen.ui.showOverlay = (component, settings) => {
    assert.equal(screen.panel, undefined);
    screen.panel = { component, settings };
    return { hide() { screen.panel = undefined; }, setHidden(value) { screen.panel.hidden = value; } };
  };
  const events = new EventEmitter(), hooks = new EventEmitter();
  const commands = new Map(), keys = new Map();
  const pi = {
    cwd, events, sessionKind: options.sessionKind,
    on(name, handler) { hooks.on(name, handler); },
    registerCommand(name, command) { commands.set(name, command.handler); },
    registerShortcut(name, shortcut) { keys.set(name, shortcut.handler); },
  };
  const manager = { getSessionId: () => 'first', getLeafId: () => 'one', getBranch: async () => [entry('first')] };
  const ctx = { hasUI: true, mode: 'tui', cwd, ui: host.ui, sessionManager: manager, isProjectTrusted: () => false };
  const dispatch = async (type, fields) => {
    for (const handler of hooks.listeners(type)) await handler({ type, ...fields }, ctx);
  };
  const api = extension(pi, { env: {}, agentDir: cwd, host: {}, ...options });
  t.after(async () => {
    await dispatch('session_shutdown');
    await rm(cwd, { recursive: true, force: true });
  });
  return { api, events, hooks, ctx, manager, host, screen, dispatch, cwd,
    start: () => dispatch('session_start'), key: name => keys.get(name)(ctx),
    dashboard: () => commands.get('dashboard')('', ctx),
    command: args => commands.get('tui-mode')(args, ctx),
    lines: () => host.nativeWidget('tui-modes-summary').render(140) };
}

test('installed locale.json and trusted project config reach the live component', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'localized-modes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const path of ['tui-modes/extension.mjs', ...['tui-modes', 'todo', 'dag', 'coordination'].map(p => `${p}/src`)]) {
    await cp(new URL(`../../${path}`, import.meta.url), join(dir, path), { recursive: true });
  }
  await writeFile(join(dir, 'tui-modes/locale.json'), '{"language":"zh-cn"}');
  const installed = await import(pathToFileURL(join(dir, 'tui-modes/extension.mjs')).href);
  const f = await fixture(t, {}, installed.default);
  await mkdir(join(f.cwd, '.omo'));
  await writeFile(join(f.cwd, '.omo/tui-modes.json'), '{"preset":"minimal","keybindings":{"cycle":"alt+x"}}');
  await f.start();
  assert.match(f.lines()[3], /协作/);
  f.ctx.isProjectTrusted = () => true;
  await f.start();
  assert.equal(f.lines().length, 1);
  await f.key('alt+x');
  assert.equal(f.lines().length, 2);
});

test('registrations before startup and queries during discovery see the same mounted catalog', async t => {
  const f = await fixture(t);
  const ready = [];
  f.events.on('tui-modes:ready', event => ready.push([event.requestId, f.host.widgetCount()]));
  f.events.emit('tui-modes:register', { id: 'early', apiVersion: 1,
    slots: { widget: 'ready', status: { text: 'available' } } });
  f.events.emit('tui-modes:query', { requestId: 'early-query' });
  await writeFile(join(f.cwd, 'tui-modes.json'), '{"enabledMods":["early"]}');
  await f.start();
  assert.deepEqual(ready, [['early-query', 2], [undefined, 2]]);
  assert.equal(f.screen.status.get('tui-modes:mod:early'), 'available');
});

test('an extension registering while the branch loads appears in the first published dashboard', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'tui-modes.json'), '{"enabledMods":["during"]}');
  f.manager.getBranch = () => {
    f.events.emit('tui-modes:register', { id: 'during', apiVersion: 1, slots: { widget: 'loaded' } });
    return [entry('first')];
  };
  await f.start();
  assert.deepEqual(f.host.nativeWidget('tui-modes:mod:during').render(40), ['loaded']);
});

test('native Todo and usage updates repaint summary, panel and mod status before turn end', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'tui-modes.json'), '{"enabledMods":["meter"]}');
  await f.start();
  f.events.emit('tui-modes:register', { apiVersion: 1, id: 'meter',
    slots: { status: snapshot => String(snapshot.usage?.totalTokens) } });
  await f.key('alt+o');
  const panel = f.screen.panel.component;
  assert.match(panel.render(42).join(''), /first/);
  let tokens = 1;
  f.manager.getUsageTotals = () => ({ totalTokens: tokens });
  for (const [event, toolName] of [['tool_result', 'todo'], ['tool_result', 'todowrite'],
    ['turn_end'], ['agent_end'], ['session_compact']]) {
    const title = `작업${++tokens}`;
    f.manager.getBranch = () => [entry(title)];
    await f.dispatch(event, { toolName });
    assert.match(f.lines().join(''), new RegExp(title));
    assert.match(panel.render(42).join(''), new RegExp(title));
    assert.equal(f.screen.status.get('tui-modes:mod:meter'), String(tokens));
  }
  f.manager.getBranch = () => [entry('unrelated')];
  await f.dispatch('tool_result', { toolName: 'read' });
  assert.doesNotMatch(f.lines().join(''), /unrelated/);
});

test('preset and explicit panel state survive tree navigation but not a session switch', async t => {
  const f = await fixture(t);
  await f.start();
  assert.equal(f.screen.panel, undefined);
  await f.command('set compact');
  assert.equal(f.lines().length, 2);
  await f.key('alt+m');
  assert.equal(f.lines().length, 4);
  await f.command('set side-panel');
  assert.equal(f.screen.panel.hidden, false);
  await f.key('alt+o');
  assert.equal(f.screen.panel.hidden, true);
  await f.dispatch('session_tree');
  assert.equal((await f.command('current')).panelEnabled, false);
  assert.equal(f.screen.panel, undefined);
  f.manager.getSessionId = () => 'second';
  await f.start();
  assert.equal((await f.command('current')).preset, 'standard');
});

for (const control of ['/dashboard', 'alt+g']) {
  test(`${control} reports the visible modal state on open and close`, async t => {
    const f = await fixture(t);
    await f.start();
    const toggle = control === '/dashboard' ? f.dashboard : () => f.key(control);
    for (const visible of [true, false]) {
      const result = await toggle();
      assert.equal(Boolean(f.screen.modal), visible);
      assert.deepEqual(result, { ok: true, command: 'overlay', overlay: visible });
      assert.deepEqual(f.host.notes.at(-1), [visible ? 'Dashboard overlay opened.' : 'Dashboard overlay closed.', 'info']);
    }
  });
}

test('a refused host mount reports failure without announcing an open', async t => {
  const f = await fixture(t);
  await f.start();
  f.ctx.ui.custom = async () => { throw new Error('mount denied'); };
  for (const toggle of [f.dashboard, () => f.key('alt+g')]) {
    const before = f.host.notes.length;
    assert.equal((await toggle()).ok, false);
    assert.deepEqual(f.host.notes.slice(before), [['Dashboard command failed: mount denied', 'error']]);
  }
});

test('shutdown before the handle cancels the command and releases a late mount', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  await f.start();
  const held = Promise.withResolvers(), custom = f.ctx.ui.custom;
  f.ctx.ui.custom = (factory, options) => custom(factory, { onHandle: () => held.resolve(options.onHandle) });
  const command = f.dashboard();
  const attach = await held.promise;
  await f.dispatch('session_shutdown');
  assert.equal((await command).ok, false);
  attach({});
  assert.equal(f.screen.modal, undefined);
  assert.deepEqual(f.host.notes, []);
});

test('ten reloads close modal and panel, release bus and widgets, and never duplicate prompt hooks', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) {
    await f.start();
    await f.command('panel on');
    const visible = () => f.screen.panel.settings.visible(140, 28);
    assert.equal(visible(), true);
    await f.dispatch('ui_prompt_start');
    assert.equal(visible(), false);
    await f.dispatch('ui_prompt_end');
    assert.equal(visible(), true);
    await f.key('alt+g');
    assert.match(f.screen.modal.render(100).join(''), /first/);
    assert.equal(visible(), false);
    await f.dispatch('session_shutdown');
    assert.equal(f.screen.modal, undefined);
    assert.equal(f.screen.panel, undefined);
    assert.equal(f.host.widgetCount() + f.screen.status.size, 0);
    assert.deepEqual(f.events.eventNames(), []);
    assert.equal(f.hooks.listenerCount('ui_prompt_start'), 1);
    assert.deepEqual([f.api.activeListeners, f.api.activeTimers, f.api.activeOverlays], [0, 0, 0]);
  }
});

test('trusted discovery precedes ready; late widgets update and throwing slots are quarantined', async t => {
  const f = await fixture(t);
  await mkdir(join(f.cwd, 'tui-mods'));
  await writeFile(join(f.cwd, 'tui-mods', 'broken.mjs'),
    `export default {id:'broken',apiVersion:1,slots:{status(){throw new Error('oops')}}}`);
  await writeFile(join(f.cwd, 'tui-modes.json'), '{"enabledMods":["broken","later"],"trustedMods":["broken"]}');
  const ready = [];
  f.events.on('tui-modes:ready', value => ready.push(value));
  await f.start();
  assert.deepEqual(ready[0].quarantined, ['broken']);
  f.events.emit('tui-modes:register', { id: 'later', apiVersion: 1,
    slots: { widget: { render: (_, { preset }) => [`\x1b[31m${preset}`] } } });
  f.events.emit('tui-modes:query', { requestId: 'probe' });
  assert.equal(ready.at(-1).requestId, 'probe');
  assert.deepEqual(ready.at(-1).mods.map(mod => mod.id), ['later']);
  await f.command('set minimal');
  assert.deepEqual(f.host.nativeWidget('tui-modes:mod:later').render(40), ['minimal']);
  assert.equal(f.host.notes.filter(([message]) => message.includes('oops')).length, 1);
  f.events.emit('tui-modes:unregister', 'later');
  assert.equal(f.host.widgetCount(), 1);
});

test('retiring a session aborts pending reads before a replacement paints', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers(), entered = Promise.withResolvers();
  f.manager.getBranch = (_, { signal }) => { entered.resolve(signal); return pending.promise; };
  const old = f.start();
  const signal = await entered.promise;
  f.manager.getBranch = () => [entry('replacement')];
  await f.dispatch('session_tree');
  assert.equal(signal.aborted, true);
  pending.resolve([entry('stale')]);
  await old;
  assert.match(f.lines().join(''), /replacement/);
});

test('worker, child, RPC and headless contexts never read config or mount widgets', async t => {
  let reads = 0;
  for (const context of [{ sessionKind: 'worker' }, { file: '/senpi-task/children/x' }, { mode: 'rpc' }, { hasUI: false }]) {
    const f = await fixture(t, { sessionKind: context.sessionKind, readConfig() { reads++; return {}; } });
    Object.assign(f.ctx, context);
    f.manager.getSessionFile = () => context.file;
    await f.start();
    assert.equal(f.host.widgetCount(), 0);
    assert.deepEqual(f.events.eventNames(), []);
  }
  assert.equal(reads, 0);
});

test('/tui-mode theme and renderer invalidate+requestRender without setTheme and persist per session', async t => {
  const f = await fixture(t);
  let invalidations = 0, renders = 0, setThemeCalls = 0;
  f.ctx.ui.setTheme = () => { setThemeCalls++; };
  f.screen.ui.invalidate = () => { invalidations++; };
  f.screen.ui.requestRender = () => { renders++; };
  await f.start();
  assert.deepEqual(await f.command('theme oled'), { ok: true, command: 'theme', theme: 'oled' });
  assert.deepEqual(await f.command('renderer compact'), { ok: true, command: 'renderer', renderer: 'compact' });
  assert.equal(invalidations, 2);
  assert.ok(renders >= 2);
  assert.equal(setThemeCalls, 0);
  assert.equal((await f.command('theme unknown')).ok, false);
  assert.equal((await f.command('renderer unknown')).ok, false);
  await f.dispatch('session_tree');
  const cur = await f.command('current');
  assert.equal(cur.theme, 'oled');
  assert.equal(cur.renderer, 'compact');
});

test('dock visible suppresses duplicate left widgets (todo-sidebar, omo-task, omo-dag) and restores on undock or <120 cols', async t => {
  const layoutSym = Symbol.for('@earendil-works/pi-tui/layout-node');
  class VStack {
    constructor(entries = []) { this.entries = entries; }
    render() { return []; }
    [layoutSym]() { return { type: 'vstack', entries: this.entries }; }
  }
  class ScrollView {
    constructor(component, options = {}) { this.component = component; this.options = options; }
    render(w) { return this.component.render(w); }
    dispose() {}
    [layoutSym]() { return { type: 'scroll', component: this.component, state: { primary: Boolean(this.options.primary) } }; }
  }
  class TodoWidgetComponent {
    constructor(lines) { this.lines = lines; this.model = {}; this.completionKeys = new Set(); }
    updateDisplay() {}
    invalidate() {}
    render() { return this.lines; }
  }

  const f = await fixture(t);
  const preTodo = new TodoWidgetComponent(['[•] Pre-existing Todo']);
  const transcript = new ScrollView({ render: () => ['chat'] }, { primary: true });
  const original = new VStack([
    { component: transcript, basis: 0, grow: 1 },
    { component: preTodo, basis: 1, shrink: 0 },
  ]);
  let root = original;
  Object.assign(f.screen.ui, {
    mode: 'fullscreen',
    terminal: { columns: 160, rows: 44 },
    getMountedRoots: () => [root],
    setLayoutRoot: next => { root = next; },
  });

  // Pre-existing TodoWidgetComponent renders before start.
  assert.deepEqual(preTodo.render(80), ['[•] Pre-existing Todo']);
  await f.start();
  f.ctx.ui.setWidget('omo-task', ['worker running'], { placement: 'belowEditor' });
  f.ctx.ui.setWidget('omo-dag', ['dag running'], { placement: 'belowEditor' });
  f.ctx.ui.setWidget('other-widget', ['keep me'], { placement: 'aboveEditor' });
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-task'), true);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-dag'), true);
  assert.equal(f.host.surface.extensionWidgetsAbove.has('other-widget'), true);

  // Turning dock ON hides pre-mounted todo-sidebar and suppresses omo-task / omo-dag.
  await f.command('panel on');
  assert.deepEqual(preTodo.render(80), []);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-task'), false);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-dag'), false);
  assert.equal(f.host.surface.extensionWidgetsAbove.has('other-widget'), true);

  // Updates arriving while docked are captured without appearing on the left.
  f.ctx.ui.setWidget('todo-sidebar', () => ({ render: () => ['[•] Updated Todo'], invalidate() {} }));
  f.ctx.ui.setWidget('omo-task', ['worker updated'], { placement: 'belowEditor' });
  assert.equal(f.host.surface.extensionWidgetsAbove.has('todo-sidebar'), false);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-task'), false);

  // Shrinking below 120 columns triggers Split[layout] and immediately restores latest widgets.
  f.screen.ui.terminal.columns = 119;
  root[layoutSym]();
  assert.equal(f.host.surface.extensionWidgetsAbove.has('todo-sidebar'), true);
  assert.deepEqual(f.host.surface.extensionWidgetsAbove.get('todo-sidebar').render(80), ['[•] Updated Todo']);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-task'), true);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-dag'), true);

  // Expanding back to >=120 columns hides them again.
  f.screen.ui.terminal.columns = 160;
  root[layoutSym]();
  assert.equal(f.host.surface.extensionWidgetsAbove.has('todo-sidebar'), false);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-task'), false);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-dag'), false);

  // Turning dock OFF restores all three widgets.
  await f.command('panel off');
  assert.equal(f.host.surface.extensionWidgetsAbove.has('todo-sidebar'), true);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-task'), true);
  assert.equal(f.host.surface.extensionWidgetsBelow.has('omo-dag'), true);
});
