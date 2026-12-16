import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { createSidePanel } from '../src/panel.mjs';
import { createModRegistry } from '../src/registry.mjs';
import { visibleWidth } from '../src/terminal-width.mjs';

const side = createModRegistry().resolve({ config: { ...DEFAULT_CONFIG, preset: 'side-panel' } }).config;

function host(t, config = side, options = {}) {
  const pi = Object.assign(new EventEmitter(), { events: new EventEmitter() });
  const overlays = [];
  const tui = {
    paints: 0,
    requestRender() { this.paints++; },
    showOverlay(component, layout) {
      const handle = {
        component, layout, hidden: false, removals: 0,
        setHidden(value) { this.hidden = value; },
        hide() { this.removals++; },
        visible(w = 140, h = 24) { return !this.hidden && this.layout.visible(w, h); },
      };
      overlays.push(handle);
      return handle;
    },
  };
  const panel = createSidePanel({ pi, tui, config, snapshotGetter: () => undefined, ...options });
  t.after(() => panel.dispose());
  return { pi, tui, panel, overlays };
}

test('standard leaves the overlay stack empty until requested and toggles the same passive handle', t => {
  const { panel, overlays } = host(t, DEFAULT_CONFIG);
  panel.refresh();
  panel.toggle(false);
  assert.equal(overlays.length, 0);
  panel.toggle();
  const [overlay] = overlays;
  assert.equal(overlay.layout.nonCapturing, true);
  assert.equal(overlay.component.handleInput, undefined);
  assert.equal(overlay.visible(), true);
  panel.toggle(false);
  assert.equal(overlay.hidden, true);
  panel.toggle(true);
  panel.toggle(true);
  assert.equal(overlay.visible(), true);
  assert.equal(overlays.length, 1);
});

test('side-panel follows terminal resizes and leaves room for the editor', t => {
  const { overlays: [overlay] } = host(t);
  const { anchor, width, minWidth, maxHeight, margin } = overlay.layout;
  assert.deepEqual({ anchor, width, minWidth, maxHeight, margin }, {
    anchor: 'top-right', width: '30%', minWidth: 36, maxHeight: '65%', margin: { top: 1, right: 1, bottom: 7 },
  });
  assert.deepEqual([140, 119, 140, 120].map(w => overlay.visible(w, 18)), [true, false, true, true]);
  assert.equal(overlay.visible(120, 17), false);
});

test('a custom threshold and shortcut govern both visibility and the dismiss hint', t => {
  const config = { ...side, panel: { enabled: true, minColumns: 90 }, keybindings: { panel: 'alt+w' } };
  const { overlays: [overlay] } = host(t, config);
  assert.equal(overlay.visible(89), false);
  assert.equal(overlay.visible(90), true);
  assert.match(overlay.component.render(36).join('\n'), /alt\+w dismiss/);
});

test('boxed rows keep their right border aligned with mixed-width data and no terminal controls', t => {
  const snapshot = {
    sessionId: 'current',
    todo: { counts: { closed: 1, total: 3 }, target: { content: '\x1b[31m한글👩‍💻\x1b[0m\n작업\u202e' + '界'.repeat(40) } },
    workers: { roots: [{ status: 'completed' }] },
    dag: { runs: [{ name: '검사', nodes: [{ state: 'running' }, { state: 'pending' }] }] },
    collab: { status: { state: 'connected' }, events: [] },
  };
  const { overlays: [{ component }] } = host(t, side, { snapshotGetter: () => snapshot });
  for (const width of [36, 42, 54]) {
    const lines = component.render(width);
    assert.ok(lines.length <= 10);
    for (const line of lines) {
      assert.equal(visibleWidth(line), width, line);
      assert.match(line, /^(?:╭.*╮|│.*│|├.*┤|╰.*╯)$/u);
      assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f\u202e]/u);
    }
    assert.match(lines.join('\n'), /Todo.*1\/3.*한글👩‍💻.*….*\n.*Workers.*1\/1.*\n.*DAG.*0\/2.*\n.*Collab.*0\/0/u);
    assert.match(lines.join('\n'), /alt\+o dismiss/);
  }
});

test('repaints reuse rows until the host invalidates the theme or the source refreshes', t => {
  let color = 36, snapshot;
  const theme = { fg: (_, text) => `\x1b[${color}m${text}\x1b[0m` };
  const { panel, tui, overlays: [{ component }] } = host(t, side, { theme, snapshotGetter: () => snapshot });
  const rows = component.render(36);
  assert.equal(component.render(36), rows);
  assert.match(rows[0], /\x1b\[36m/);
  assert.doesNotMatch(rows.join('\n'), /0\/0/);
  color = 34;
  component.invalidate();
  assert.match(component.render(36)[0], /\x1b\[34m/);
  snapshot = { todo: { counts: { closed: 0, total: 1 }, target: { content: 'Next' } } };
  const before = tui.paints;
  panel.refresh();
  assert.equal(tui.paints, before + 1);
  assert.match(stripVTControlCharacters(component.render(36).join('\n')), /0\/1.*Next/);
});

const asked = (requestId, waitForAnswer) => ({ request: { requestId, waitForAnswer } });

for (const first of ['asked', 'blocked']) {
  test(`an async question does not suppress the panel when ${first} arrives first`, t => {
    const { panel, pi: { events }, overlays: [overlay] } = host(t);
    const block = () => events.emit('herdr:blocked', { id: 'async', active: true, kind: 'question' });
    if (first === 'blocked') block();
    events.emit('ask-user:asked', asked('async', false));
    if (first === 'asked') block();
    assert.equal(overlay.visible(), true);
    events.emit('herdr:blocked', { id: 'async', active: false });
    events.emit('ask-user:closed', { requestId: 'async', status: 'cancelled' });
    assert.equal(panel.suppressed, false);
  });
}

test('prompts, blocking questions, host dialogs and modals release only their own suppression', t => {
  const { panel, pi, tui, overlays: [overlay] } = host(t);
  const { events } = pi;
  pi.emit('ui_prompt_start', { kind: 'select' });
  assert.equal(overlay.visible(), false);
  events.emit('ask-user:asked', asked('a', true));
  events.emit('ask-user:asked', asked('b', true));
  events.emit('ask-user:asked', asked('async', false));
  events.emit('herdr:blocked', { id: 'async', active: true, kind: 'question' });
  events.emit('herdr:blocked', { id: 'a', active: true, kind: 'question' });
  pi.emit('ui_prompt_end');
  events.emit('herdr:blocked', { id: 'a', active: false });
  events.emit('ask-user:closed', { requestId: 'a', status: 'answered' });
  assert.equal(overlay.visible(), false);
  events.emit('herdr:blocked', { id: 'host', active: true, kind: 'permission' });
  events.emit('herdr:blocked', { id: 'other', active: true });
  events.emit('ask-user:closed', { requestId: 'b', status: 'timed_out' });
  events.emit('herdr:blocked', { id: 'other', active: false });
  events.emit('herdr:blocked', { id: 'other', active: false });
  assert.equal(overlay.visible(), false);
  panel.setModalOpen(true);
  events.emit('herdr:blocked', { id: 'host', active: false });
  assert.equal(overlay.visible(), false);
  panel.setModalOpen(false);
  assert.equal(panel.suppressed, false);
  assert.equal(overlay.visible(), true);
  assert.equal(tui.paints, 2);
});

test('an interruption before opt-in is remembered, and session start clears every transient reason', t => {
  const { panel, pi, overlays } = host(t, DEFAULT_CONFIG);
  pi.emit('ui_prompt_start');
  panel.toggle(true);
  assert.equal(overlays[0].visible(), false);
  panel.setModalOpen(true);
  pi.events.emit('herdr:blocked', { active: true, id: 'dialog' });
  pi.events.emit('ask-user:asked', asked('sync', true));
  pi.events.emit('ask-user:asked', asked('reuse', false));
  pi.emit('session_start');
  assert.equal(overlays[0].visible(), true);
  pi.events.emit('herdr:blocked', { active: true, id: 'reuse' });
  assert.equal(overlays[0].visible(), false);
});

test('a malformed bus event cannot latch or prematurely release suppression', t => {
  const { panel, pi: { events } } = host(t);
  events.emit('herdr:blocked', { active: true });
  events.emit('ask-user:asked', { request: {} });
  assert.equal(panel.suppressed, false);
  events.emit('herdr:blocked', { active: true, id: 'valid' });
  events.emit('herdr:blocked', { id: 'valid' });
  assert.equal(panel.suppressed, true);
});

test('double disposal retires the handle and subscriptions and ignores late work', t => {
  const { panel, pi, tui, overlays } = host(t);
  panel.dispose();
  const paints = tui.paints;
  panel.dispose();
  panel.refresh();
  panel.toggle(true);
  panel.setModalOpen(true);
  assert.deepEqual([...pi.eventNames(), ...pi.events.eventNames()], []);
  assert.deepEqual(overlays.map(entry => entry.removals), [1]);
  assert.equal(tui.paints, paints);
  assert.deepEqual(overlays[0].component.render(36), []);
});

test('a failed initial overlay mount leaves neither bus subscribed', () => {
  const pi = Object.assign(new EventEmitter(), { events: new EventEmitter() });
  const tui = { showOverlay() { throw new Error('interrupted'); } };
  assert.throws(() => createSidePanel({ pi, tui, config: side, snapshotGetter: () => undefined }), /interrupted/);
  assert.deepEqual([...pi.eventNames(), ...pi.events.eventNames()], []);
});

test('suppressing the dock resets manual scrolling on all dock panes', t => {
  const layoutSym = Symbol.for('@earendil-works/pi-tui/layout-node');
  class VStack {
    constructor(entries = []) { this.entries = entries; }
    render() { return []; }
    handleMouse() {}
    [layoutSym]() { return { type: 'vstack', entries: this.entries }; }
  }
  class ScrollView {
    constructor(component, options = {}) { this.component = component; this.options = options; }
    render(w) { return this.component.render(w); }
    dispose() {}
    [layoutSym]() { return { type: 'scroll', component: this.component, state: { primary: Boolean(this.options.primary) } }; }
  }
  const transcript = new ScrollView({ render: () => ['chat'] }, { primary: true });
  const original = new VStack([{ component: transcript, basis: 0, grow: 1 }]);
  let root = original;
  const pi = Object.assign(new EventEmitter(), { events: new EventEmitter() });
  const tui = {
    mode: 'fullscreen',
    terminal: { columns: 160, rows: 44 },
    getMountedRoots: () => [root],
    setLayoutRoot: next => { root = next; },
    requestRender() {},
  };
  const data = { collab: { status: { state: 'connected' }, events: Array.from({ length: 20 }, (_, i) => ({
    kind: 'notify', from: 'a', to: 'b', summary: `msg ${i}`, ok: true, ts: '2026-12-15T00:00:00Z',
  })) } };
  const panel = createSidePanel({ pi, tui, config: side, snapshotGetter: () => data, language: 'en' });
  t.after(() => panel.dispose());

  const gridRows = root[layoutSym]().entries[1].component[layoutSym]().entries;
  const collabPane = gridRows[0].component[layoutSym]().entries[1].component.component;
  collabPane.handleMouse({ type: 'wheel', wheelDelta: -2 });
  assert.match(stripVTControlCharacters(collabPane.render(37).join('\n')), /Follow OFF/);

  panel.setModalOpen(true);
  panel.setModalOpen(false);
  assert.match(stripVTControlCharacters(collabPane.render(37).join('\n')), /Follow ON/);
});

test('dock 125ms spinner timer skips requestRender when all panes are idle and renders at 8 FPS when active', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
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
  const transcript = new ScrollView({ render: () => ['chat'] }, { primary: true });
  const original = new VStack([{ component: transcript, basis: 0, grow: 1 }]);
  let root = original, paints = 0;
  let snapshot = { sessionId: 's1', workers: { tasks: [{ id: 'w1', status: 'completed' }] }, dag: { runs: [] }, collab: { events: [] } };
  const pi = Object.assign(new EventEmitter(), { events: new EventEmitter() });
  const tui = {
    mode: 'fullscreen',
    terminal: { columns: 160, rows: 44 },
    getMountedRoots: () => [root],
    setLayoutRoot: next => { root = next; },
    requestRender: () => { paints++; },
  };
  const panel = createSidePanel({ pi, tui, config: side, snapshotGetter: () => snapshot, language: 'en' });
  t.after(() => panel.dispose());

  const idleBefore = paints;
  t.mock.timers.tick(3000);
  assert.equal(paints, idleBefore);

  snapshot = { sessionId: 's1', workers: { tasks: [{ id: 'w1', status: 'running' }] }, dag: { runs: [] }, collab: { events: [] } };
  t.mock.timers.tick(2000);
  assert.equal(paints, idleBefore + 16);
});

test('createWidgetSuppression skips non-writable ui.setWidget without throwing', async () => {
  const { createWidgetSuppression } = await import('../src/widget-suppression.mjs');
  const base = { setWidget() {} };
  const ui = Object.create(base, { setWidget: { value() {} } });
  let docked = false;
  const suppression = createWidgetSuppression({ ctx: { ui }, isDocked: () => docked });
  assert.doesNotThrow(() => suppression.sync());
  docked = true;
  assert.doesNotThrow(() => suppression.sync());
  assert.doesNotThrow(() => suppression.dispose());
});

test('createWidgetSuppression suppresses and restores JobWidgetAreaComponent and job-widgets key', async () => {
  const { createWidgetSuppression } = await import('../src/widget-suppression.mjs');
  class JobWidgetAreaComponent {
    render() { return ['▶ exec5']; }
  }
  const jobComp = new JobWidgetAreaComponent();
  const root = { children: [jobComp] };
  const calls = [];
  const ui = { setWidget(k, c) { calls.push([k, c]); } };
  let docked = false;
  const suppression = createWidgetSuppression({ ctx: { ui }, isDocked: () => docked });
  const tui = { getMountedRoots: () => [root] };
  assert.deepEqual(jobComp.render(80), ['▶ exec5']);
  docked = true;
  suppression.sync(tui);
  assert.deepEqual(jobComp.render(80), []);
  assert.ok(suppression.suppressedKeys.includes('job-widgets'));
  ui.setWidget('job-widgets', ['line']);
  assert.equal(calls.at(-1)[1], undefined);
  docked = false;
  suppression.sync(tui);
  assert.deepEqual(calls.at(-1), ['job-widgets', ['line']]);
  suppression.dispose();
});
