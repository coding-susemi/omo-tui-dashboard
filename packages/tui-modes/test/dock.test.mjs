import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';
import { projectNativeTodo } from '../../todo/src/native-todo.mjs';
import { workersSections } from '../../dag/src/render.mjs';
import { SPINNER_INTERVAL_MS, createDockPane, dockNeedsSpinner, dockNeedsTick, paneNeedsTick } from '../src/dock-pane.mjs';
import { dockSize, mountDock } from '../src/dock.mjs';
import { visibleWidth } from '../src/terminal-width.mjs';

function panel(role, data, rows = 21) {
  const pane = createDockPane(role, {
    language: 'ko', snapshotGetter: () => data, rows: () => rows, border: text => text,
  });
  return {
    draw(columns = 42) {
      const lines = pane.render(columns);
      assert.equal(lines.length, rows);
      for (const line of lines) {
        assert.equal(visibleWidth(line), columns, line);
      }
      assert.equal(plain(lines[0]), ' ┌' + '─'.repeat(columns - 3) + '┐');
      assert.equal(plain(lines[2]), ' ├' + '─'.repeat(columns - 3) + '┤');
      assert.equal(plain(lines.at(-3)), ' ├' + '─'.repeat(columns - 3) + '┤');
      assert.equal(plain(lines.at(-1)), ' └' + '─'.repeat(columns - 3) + '┘');
      for (const body of [lines[1], ...lines.slice(3, -3), lines.at(-2)]) {
        assert.match(plain(body), /^ │ .* │$/);
      }
      return plain(lines.join('\n'));
    },
    mouse: pane.handleMouse,
  };
}

test('the responsive split divides top and bottom boxes cleanly with zero wasted divider row', () => {
  assert.deepEqual(dockSize({ columns: 160, rows: 44 }), { width: 74, left: 37, top: 22, bottom: 22 });
  assert.deepEqual(dockSize({ columns: 120, rows: 19 }), { width: 56, left: 28, top: 9, bottom: 10 });
  assert.equal(dockSize({ columns: 119, rows: 44 }, 80), undefined);
  assert.equal(dockSize({ columns: 160, rows: 18 }), undefined);
  assert.equal(dockSize({ columns: 160, rows: 44 }, 170), undefined);
});

test('folded Todo phases keep original ordinals and leave pending phases readable', () => {
  const phases = [
    { name: '재현', tasks: [{ content: '과거 항목', status: 'completed' }] },
    { name: '수정', tasks: [{ content: '입력 검사', status: 'in_progress' }] },
    { name: '검증', tasks: [{ content: '회귀 확인', status: 'pending' }] },
  ];
  const todo = projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state', data: { phases } }]);
  const view = panel('todo', { todo });
  const text = view.draw();
  assert.match(text, /▸ I\. 재현 1\/1/);
  assert.doesNotMatch(text, /과거 항목/);
  assert.match(text, /II\. 수정 0\/1.*\n │ \[•\] 입력 검사/);
  assert.match(text, /III\. 검증 0\/1.*\n │ \[ \] 회귀 확인/);
  for (const type of ['press', 'drag', 'release']) assert.equal(view.mouse({ type }), undefined);
  assert.equal(view.mouse({ type: 'wheel', wheelDelta: 1 }).handled, true);
  assert.match(view.draw(), /과거 항목.*\n.*\n.*\n[\s\S]*Follow OFF/);
  view.mouse({ type: 'wheel', wheelDelta: -1 });
  assert.equal(view.draw(), text);
});

test('a shorter snapshot cannot strand manual scrolling beyond the new follow range', () => {
  const data = {};
  const project = count => projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state',
    data: { todos: Array.from({ length: count }, (_, i) => ({
      content: `항목 ${i}`, status: i === count - 1 ? 'in_progress' : 'pending',
    })) } }]);
  data.todo = project(30);
  const view = panel('todo', data, 10);
  assert.match(view.draw(), /항목 29/);
  view.mouse({ type: 'wheel', wheelDelta: -1 });
  assert.match(view.draw(), /Follow OFF/);
  data.todo = project(2);
  view.draw(38);
  view.mouse({ type: 'wheel', wheelDelta: 1 });
  assert.match(view.draw(38), /Follow ON/);
});

test('collaboration makes room for the archive without swallowing a pending request or splitting replies', () => {
  const message = { kind: 'notify', from: '분석', to: '검증', summary: '기록', ok: true };
  const events = [
    { ...message, kind: 'ask', id: 'open', summary: '아직 대기', ok: null },
    ...Array.from({ length: 8 }, () => message),
    { ...message, kind: 'ask', id: 'recent', summary: '최근 질문', ok: null },
    { ...message, kind: 'ask', id: 'recent', phase: 'reply', summary: '최근 답변' },
  ];
  const collab = { events, status: { state: 'connected' }, advisor: { state: 'on', consults: 2, stops: 0 } };
  const text = panel('collab', { collab }, 17).draw();
  assert.match(text, /Collab \[9\/10\]  wait 1/);
  assert.match(text, /▸ 이전 흐름 7건 완료/);
  assert.match(text, /아직 대기/);
  assert.match(text, /최근 질문.*\n │ ↳ 최근 답변/);
  assert.match(text, /Advisor ● on.*\n │ 2 consults · 0 STOP/);
  assert.doesNotMatch(panel('collab', { collab: { ...collab, advisorScope: 'global' } }).draw(), /2 consults/);
});

test('Workers folds safe completions only and preserves activity and failures in subtrees', () => {
  const tasks = [
    { id: 'old', description: 'CLOSED', status: 'completed' },
    { id: 'bad', description: 'CHECK', status: 'completed' },
    { id: 'failed', parentTaskId: 'bad', description: 'FAILED', status: 'failed' },
    { id: 'root', description: 'RUN', status: 'running', agent: 'deep', model: 'model', turns: 4 },
    { id: 'child', parentTaskId: 'root', description: 'CHILD', status: 'running' },
    { id: 'linked', description: 'GRAPH ONLY', status: 'running' },
  ];
  const runs = [{ nodes: [{ taskId: 'linked', state: 'running' }] }];
  const workers = { tasks, ...workersSections({ tasks, runs }) };
  const text = panel('tasks', { sessionId: 'own', workers, dag: { runs } }).draw();
  assert.match(text, /Workers \[2\/3\]/);
  assert.match(text, /▸ 기록 \(1\)/);
  assert.doesNotMatch(text, /CLOSED|GRAPH ONLY/);
  assert.match(text, /\[deep\] model.*\n │ ▌4 turns/);
  assert.match(text, /Subtasks \(1\).*\n │ ▌↳ .*CHILD/);
  assert.match(text, /FAILED/);
});

test('the active graph wins over a newer completed run; folding keeps both dependencies and CJK cell limits', () => {
  const nodes = [
    { id: 'a', label: 'HIDDEN', state: 'completed' },
    { id: 'b', label: '한글', state: 'running' },
    { id: 'c', label: '준비', state: 'pending' },
    { id: 'd', label: '대기', state: 'blocked' },
  ];
  const edges = [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'd' }];
  const runs = [{ id: 'new', name: 'NEW', nodes: [nodes[0]], edges: [], status: 'completed' },
    { id: 'old', name: '작업'.repeat(30), status: 'running', nodes, edges }];
  const view = panel('dag', { sessionId: 'own', dag: { runs } });
  for (const width of [37, 42, 50]) {
    const text = view.draw(width);
    assert.match(text, /DAG \[1\/4\].*run 1/);
    assert.doesNotMatch(text, /HIDDEN|NEW/);
    assert.match(text, /▸ 완료 1개 · 단계 1–1/);
    assert.match(text, /├▌.*한글/);
    assert.match(text, /└ ○ 준비/);
    assert.match(text, /└ ◌ 대기  ← 한글/);
  }
});

test('dock focus-out on chat mouse press, chat wheel, or keyboard input resets Follow OFF panes to Follow ON', () => {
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
  const listeners = new Set();
  let root = original, renders = 0;
  const tui = {
    mode: 'fullscreen',
    terminal: { columns: 160, rows: 44 },
    getMountedRoots: () => [root],
    setLayoutRoot: next => { root = next; },
    requestRender: () => { renders++; },
    addInputListener: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const data = {
    todo: projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state', data: {
      todos: Array.from({ length: 30 }, (_, i) => ({ content: `항목 ${i}`, status: i === 29 ? 'in_progress' : 'pending' })),
    } }]),
  };
  const dock = mountDock({ tui, language: 'ko', snapshotGetter: () => data, minColumns: 120, suppressed: () => false });
  const splitEntries = root[layoutSym]().entries;
  const chat = splitEntries[0].component;
  const gridRows = splitEntries[1].component[layoutSym]().entries;
  const todoScroll = gridRows[0].component[layoutSym]().entries[0].component;
  const todoPane = todoScroll.component;
  assert.match(plain(todoPane.render(37)[0]), /^┃ ┌─+┐$/);

  assert.match(plain(todoPane.render(37).join('\n')), /Follow ON/);
  todoPane.handleMouse({ type: 'wheel', wheelDelta: -1 });
  assert.match(plain(todoPane.render(37).join('\n')), /Follow OFF/);
  // Continuing to wheel inside the dock keeps Follow OFF.
  todoPane.handleMouse({ type: 'wheel', wheelDelta: -1 });
  assert.match(plain(todoPane.render(37).join('\n')), /Follow OFF/);

  // Focus/mouse-move/SGR sequences should not clear manual scroll; chat press restores Follow ON without consuming.
  for (const seq of ['\x1b[I', '\x1b[O', '\x1b[<64;10;10M']) {
    for (const fn of listeners) fn(seq);
  }
  assert.match(plain(todoPane.render(37).join('\n')), /Follow OFF/);
  assert.equal(chat.handleMouse({ type: 'move' }), undefined);
  assert.match(plain(todoPane.render(37).join('\n')), /Follow OFF/);

  const beforeRenders = renders;
  assert.equal(chat.handleMouse({ type: 'press' }), undefined);
  assert.ok(renders > beforeRenders);
  assert.match(plain(todoPane.render(37).join('\n')), /Follow ON/);

  // Keyboard input in chat also resets Follow OFF to Follow ON.
  todoPane.handleMouse({ type: 'wheel', wheelDelta: -1 });
  assert.match(plain(todoPane.render(37).join('\n')), /Follow OFF/);
  for (const fn of listeners) fn('a');
  assert.match(plain(todoPane.render(37).join('\n')), /Follow ON/);

  // Chat wheel resets Follow OFF too.
  todoPane.handleMouse({ type: 'wheel', wheelDelta: -1 });
  assert.match(plain(todoPane.render(37).join('\n')), /Follow OFF/);
  assert.equal(chat.handleMouse({ type: 'wheel', wheelDelta: 1 }), undefined);
  assert.match(plain(todoPane.render(37).join('\n')), /Follow ON/);

  dock.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(root, original);
});

test('idle dock panes reuse cached lines across seconds while active panes advance', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(Date.UTC(2026, 11, 16, 0, 0, 0));
  const idle = {
    sessionId: 's1',
    todo: projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state', data: { todos: [{ content: 'Done', status: 'completed' }] } }]),
    workers: { tasks: [{ id: 'w1', status: 'completed', startedAt: '2026-12-16T00:00:00Z', completedAt: '2026-12-16T00:00:01Z' }] },
    dag: { runs: [{ id: 'r1', status: 'completed', nodes: [{ id: 'n1', state: 'completed' }], edges: [] }] },
    collab: { status: { state: 'connected' }, events: [{ kind: 'notify', from: 'a', to: 'b', summary: 'ok', ok: true, ts: '2026-12-16T00:00:00Z' }] },
  };
  assert.equal(dockNeedsTick(idle), false);
  for (const role of ['todo', 'collab', 'tasks', 'dag']) {
    assert.equal(paneNeedsTick(role, idle), false);
    const pane = createDockPane(role, { language: 'en', snapshotGetter: () => idle, rows: () => 18, border: x => x });
    const first = pane.render(37);
    t.mock.timers.tick(5000);
    assert.equal(pane.render(37), first);
  }
  const active = {
    ...idle,
    workers: { tasks: [{ id: 'w2', status: 'running', startedAt: '2026-12-16T00:00:00Z' }] },
  };
  assert.equal(paneNeedsTick('tasks', active), true);
  assert.equal(paneNeedsTick('todo', active), false);
  assert.equal(dockNeedsTick(active), true);
  assert.equal(dockNeedsSpinner(active), true);
  assert.equal(dockNeedsSpinner(idle), false);
  const taskPane = createDockPane('tasks', { language: 'en', snapshotGetter: () => active, rows: () => 18, border: x => x });
  const todoPane = createDockPane('todo', { language: 'en', snapshotGetter: () => active, rows: () => 18, border: x => x });
  const before = taskPane.render(37);
  const todoBefore = todoPane.render(37);
  t.mock.timers.tick(SPINNER_INTERVAL_MS);
  assert.notEqual(taskPane.render(37), before);
  assert.equal(todoPane.render(37), todoBefore);
});
