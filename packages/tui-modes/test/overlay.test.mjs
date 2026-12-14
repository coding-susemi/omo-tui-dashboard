import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { projectNativeTodo } from '../../todo/src/native-todo.mjs';
import { workersSections } from '../../dag/src/render.mjs';
import { layers } from '../../dag/src/model.mjs';
import { createDashboardOverlay } from '../src/overlay.mjs';
import { createSidePanel } from '../src/panel.mjs';
import { visibleWidth } from '../src/terminal-width.mjs';

const todo = (...items) => projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state',
  data: { todos: items.map(content => ({ content })) } }]);

function snapshot() {
  const tasks = [
    { id: 'build', description: 'Compiling', status: 'running' },
    { id: 'check', description: 'Checking', status: 'running', progress: 'Final review' },
  ];
  const run = { id: 'release', name: 'Release', status: 'running', nodes: [
    { id: 'ship', label: 'Publish', state: 'pending' },
    { id: 'make', label: 'Bundle', state: 'running', taskId: 'build' },
  ], edges: [{ from: 'make', to: 'ship' }] };
  const runs = [{ ...run, layers: layers(run) }];
  return {
    sessionId: 'own', todo: todo('Design', '한글 작업 필터', 'Review'),
    workers: { tasks, ...workersSections({ tasks, runs }) }, dag: { runs },
    collab: { status: { state: 'connected' }, advisorScope: 'session',
      advisor: { state: 'on', consults: 2, stops: 1 }, events: [
        { id: 'a', kind: 'ask', from: 'lead', to: 'reviewer', summary: 'Ready?', ok: null },
        { id: 'a', kind: 'ask', phase: 'reply', from: 'reviewer', summary: 'Approved', ok: true },
      ] },
  };
}

function host(t, options = {}) {
  const state = snapshot();
  const tui = { terminal: { rows: 18 }, requestRender() { this.dirty = true; } };
  const visibility = [], calls = [], releases = [];
  const pi = Object.assign(new EventEmitter(), { events: new EventEmitter() });
  const panel = createSidePanel({ pi, tui, snapshotGetter: () => state });
  const ui = {
    custom(factory, layout) {
      const result = Promise.withResolvers();
      const call = {
        layout, suppressed: panel.suppressed,
        mount() {
          this.component = factory(tui, options.theme, {}, () => {
            releases.push('done');
            result.resolve();
          });
        },
        attach() { layout.onHandle({ hide: () => releases.push('hide') }); },
      };
      calls.push(call);
      if (!options.held) { call.mount(); call.attach(); }
      return result.promise;
    },
  };
  const overlay = createDashboardOverlay({ ctx: { ui }, snapshotGetter: () => state, config: options.config,
    onVisibilityChange(open) { visibility.push(open); panel.setModalOpen(open); } });
  t.after(() => { overlay.dispose(); panel.dispose(); });
  const press = (...keys) => { for (const key of keys) calls.at(-1).component.handleInput(key); };
  const frame = (width = 80) => calls.at(-1).component.render(width).map(stripVTControlCharacters);
  return { state, tui, ui, overlay, visibility, calls, releases, panel, press, frame, text: () => frame().join('\n') };
}

test('centered modal suppresses the panel before custom, rejects re-entry and releases once on toggle', async t => {
  const h = host(t);
  const opened = h.overlay.toggle();
  assert.equal(h.calls[0].suppressed, true);
  assert.equal(h.calls[0].layout.overlay, true);
  assert.deepEqual(h.calls[0].layout.overlayOptions, { anchor: 'center', width: '86%', minWidth: 50, maxHeight: '85%' });
  assert.equal(await h.overlay.open(), false);
  h.overlay.toggle();
  await opened;
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.releases, ['done']);
  assert.deepEqual(h.visibility, [true, false]);
  assert.equal(h.panel.suppressed, false);
});

test('digits, tab, backtab and arrows reach each source, preserving worker exclusions and DAG order', t => {
  const h = host(t);
  h.overlay.open();
  assert.match(h.text(), /Design/);
  for (const [key, body] of [['\t', /Checking/], ['\x1b[C', /Bundle.*\n.*Publish/], ['4', /Ready\?/],
    ['\t', /Design/], ['\x1b[Z', /Advisor/], ['\x1b[D', /Bundle/], ['1', /Design/], ['3', /Publish/], ['2', /Checking/]]) {
    h.tui.dirty = false;
    h.press(key);
    assert.equal(h.tui.dirty, true);
    assert.match(h.text(), body);
  }
  assert.doesNotMatch(h.text(), /Compiling/);
  h.press('4', '\r');
  assert.match(h.text(), /Approved/);
});

test('worker selection and expanded details follow identity through insertion, tab switch and repaint', t => {
  const h = host(t);
  h.overlay.open();
  h.press('2', '\r');
  assert.match(h.text(), /Final review/);
  h.press('1');
  h.state.workers.roots.unshift({ id: 'other', description: 'Deploy', status: 'running' });
  h.calls[0].component.invalidate();
  h.press('2');
  assert.match(h.text(), /›.*Checking.*\n.*Final review/);
  h.press('\r');
  assert.doesNotMatch(h.text(), /Final review/);
});

test('paging and arrow keys keep the selected Todo and scrolled window on updates', t => {
  const h = host(t);
  const list = Array.from({ length: 50 }, (_, i) => `Task ${i}`);
  h.state.todo = todo(...list);
  h.overlay.open();
  const visible = h.frame().filter(line => line.includes('Task ')).length;
  h.press('\x1b[6~');
  assert.match(h.text(), new RegExp(`›.*Task ${visible}\\b`));
  assert.doesNotMatch(h.text(), /Task 0\b/);
  h.press('\x1b[B', '3', '1');
  h.state.todo = todo('New', ...list);
  assert.match(h.text(), new RegExp(`›.*Task ${visible + 1}\\b`));
  h.press('\x1b[5~', '\x1b[A');
  assert.match(h.text(), /›.*Task 0\b/);
});

test('Korean filter survives updates and tab switches; q is text until Esc clears the filter', async t => {
  const h = host(t);
  const opened = h.overlay.open();
  h.press('/', '한글 작업 필터', 'q');
  assert.doesNotMatch(h.text(), /›.*한글/);
  h.press('\x7f', '\t');
  assert.match(h.text(), /Checking/);
  h.state.todo = todo('Review', '한글 작업 필터 결과');
  h.press('\x1b[Z');
  assert.match(h.text(), /›.*한글 작업 필터 결과/);
  assert.doesNotMatch(h.text(), /Review/);
  h.press('\x1b');
  assert.match(h.text(), /Review/);
  assert.deepEqual(h.releases, []);
  h.press('\x1b');
  await opened;
  assert.deepEqual(h.releases, ['done']);
});

test('filter text that spells a key name stays literal and Backspace erases one grapheme', t => {
  const h = host(t);
  h.state.todo = todo('escape right', 'Another');
  h.overlay.open();
  h.press('/', 'escape', '\x1b[200~ right👩‍💻\x1b[201~', '\x7f');
  assert.match(h.text(), /›.*escape right/);
  assert.doesNotMatch(h.text(), /Another|👩|💻/u);
  assert.deepEqual(h.releases, []);
});

test('a narrow filter shows the last edit rather than clipping the cursor end', t => {
  const h = host(t);
  h.overlay.open();
  h.press('/', '한글 작업 필터'.repeat(10), '끝👩‍💻');
  const footer = h.frame(51).at(-2);
  assert.match(footer, /….*끝👩‍💻/u);
  assert.equal(visibleWidth(footer), 51);
});

test('reserved chords cannot close a modal; Alt+G closes even while filtering', async t => {
  const h = host(t, { config: { keybindings: { overlay: 'alt+q' } } });
  const opened = h.overlay.open();
  h.press('\x1bq', '\x0f', '\x1b[1;3C', '/');
  assert.deepEqual(h.releases, []);
  h.press('\x1bg', '\x1bg');
  await opened;
  assert.deepEqual(h.releases, ['done']);
});

test('frames fit narrow terminals and strip terminal controls without splitting emoji', t => {
  const h = host(t, { theme: { fg: (_, text) => `\x1b[36m${text}\x1b[0m` } });
  h.state.todo = todo('\x1b[2J작업\u202e\n' + '👩‍💻'.repeat(60));
  h.overlay.open();
  for (const width of [1, 10, 24, 40, 60, 79, 80, 119, 120, 144, 180]) {
    const lines = h.frame(width);
    assert.ok(lines.length <= 15);
    if (width >= 24) assert.match(lines.join(''), /작업.*👩‍💻/u);
    for (const line of lines) {
      assert.equal(visibleWidth(line), width);
      assert.doesNotMatch(line, /[\p{Control}\u202e]|👩(?!‍💻)|(?<!👩‍)💻/u);
    }
  }
});

for (const phase of ['factory', 'handle', 'mounted']) {
  test(`shutdown during ${phase} waits for mount before releasing once, without stale input`, async t => {
    const h = host(t, { held: true });
    const opened = h.overlay.open();
    const call = h.calls[0];
    if (phase !== 'factory') call.mount();
    if (phase === 'mounted') call.attach();
    h.overlay.dispose();
    h.overlay.dispose();
    await opened;
    assert.deepEqual(h.visibility, [true, false]);
    if (phase !== 'mounted') assert.deepEqual(h.releases, []);
    if (phase === 'factory') call.mount();
    if (phase !== 'mounted') call.attach();
    h.press('q');
    assert.deepEqual(h.frame(), []);
    assert.deepEqual(h.releases, ['done']);
    assert.equal(await h.overlay.open(), false);
  });
}

test('render errors close the host component and reach the opener without crashing the TUI', async t => {
  const h = host(t);
  const opened = h.overlay.open();
  Object.defineProperty(h.state, 'todo', { get() { throw new TypeError('bad snapshot'); } });
  assert.deepEqual(h.frame(), []);
  await assert.rejects(opened, /bad snapshot/);
  assert.deepEqual(h.releases, ['done']);
  assert.deepEqual(h.visibility, [true, false]);
});

test('a refused custom UI restores visibility and a fresh modal can quit normally', async t => {
  const h = host(t);
  const custom = h.ui.custom;
  h.ui.custom = async () => { throw new TypeError('refused'); };
  await assert.rejects(h.overlay.open(), /refused/);
  h.ui.custom = custom;
  const retry = h.overlay.open();
  assert.equal(h.calls.length, 1, 'retry reaches the host after refusal');
  h.press('q');
  await retry;
  assert.deepEqual(h.visibility, [true, false, true, false]);
  assert.deepEqual(h.releases, ['done']);
});
