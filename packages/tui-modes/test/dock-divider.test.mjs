import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';
import { workersSections } from '../../dag/src/render.mjs';
import { createDockPane } from '../src/dock-pane.mjs';
import { mountDock } from '../src/dock.mjs';
import { visibleWidth } from '../src/terminal-width.mjs';

function makeDockHost() {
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
  const tui = {
    mode: 'fullscreen',
    terminal: { columns: 160, rows: 44 },
    getMountedRoots: () => [root],
    setLayoutRoot: next => { root = next; },
    requestRender: () => {},
  };
  return { tui, getRoot: () => root, layoutSym };
}

function makeWorkersSnapshot() {
  const now = Date.UTC(2026, 11, 19, 0, 15, 0);
  const tasks = [
    { id: 'w1', description: 'UI 레이아웃 분석 및 토큰 조사', status: 'running', agent: 'explore', model: 'claude-sonnet-4', turns: 5, startedAt: new Date(now - 90000).toISOString() },
    { id: 'w2', description: '워커 구분선 스타일 분리 구현', status: 'running', agent: 'deep', model: 'gpt-5.4', turns: 3, startedAt: new Date(now - 45000).toISOString() },
    { id: 'w3', description: '4분면 박스 폭 계산 및 정렬 검증', status: 'running', agent: 'quick', model: 'claude-haiku-4', turns: 2, startedAt: new Date(now - 18000).toISOString() },
    { id: 'w4', description: '기존 스냅샷 수집 완료', status: 'completed', agent: 'explore', model: 'claude-sonnet-4', turns: 4, startedAt: new Date(now - 240000).toISOString(), completedAt: new Date(now - 200000).toISOString() },
    { id: 'w5', description: '회귀 테스트 시나리오 정리 완료', status: 'completed', agent: 'quick', model: 'claude-haiku-4', turns: 2, startedAt: new Date(now - 310000).toISOString(), completedAt: new Date(now - 280000).toISOString() },
  ];
  const workers = { tasks, ...workersSections({ tasks, runs: [] }) };
  return { sessionId: 'own', workers, dag: { runs: [] } };
}

test('Workers outer box chrome and internal worker dividers use distinct styles and keep exact widths', () => {
  const { tui, getRoot, layoutSym } = makeDockHost();
  const borderSgr = '\x1b[38;2;102;131;222m';
  const mutedSgr = '\x1b[38;2;122;126;138m';
  const theme = {
    fg(token, text) {
      if (token === 'border') return `${borderSgr}${text}\x1b[39m`;
      if (token === 'borderMuted') return `${mutedSgr}${text}\x1b[39m`;
      return text;
    },
  };
  const data = makeWorkersSnapshot();
  const dock = mountDock({ tui, theme, language: 'ko', snapshotGetter: () => data, minColumns: 120, suppressed: () => false });
  try {
    const gridRows = getRoot()[layoutSym]().entries[1].component[layoutSym]().entries;
    const workersPane = gridRows[1].component[layoutSym]().entries[0].component.component;

    for (const width of [37, 44, 52]) {
      const linesOn = workersPane.render(width);
      assert.equal(linesOn.length, 22);
      for (const line of linesOn) assert.equal(visibleWidth(line), width, plain(line));

      assert.equal(plain(linesOn[0]), '┃ ┌' + '─'.repeat(width - 4) + '┐');
      assert.equal(plain(linesOn[2]), '┃ ├' + '─'.repeat(width - 4) + '┤');
      assert.equal(plain(linesOn.at(-3)), '┃ ├' + '─'.repeat(width - 4) + '┤');
      assert.equal(plain(linesOn.at(-1)), '┃ └' + '─'.repeat(width - 4) + '┘');
      assert.ok(linesOn[2].includes(borderSgr));
      assert.ok(linesOn.at(-3).includes(borderSgr));

      const bodyOn = linesOn.slice(3, -3);
      for (const row of bodyOn) {
        assert.match(plain(row), /^┃ │ .* │$/);
        assert.doesNotMatch(plain(row), /^┃ ├/);
      }
      const expectedInner = '┈'.repeat(width - 6);
      const dividersOn = bodyOn.filter(row => plain(row) === `┃ │ ${expectedInner} │`);
      assert.equal(dividersOn.length, 2, 'three active workers are separated by two subtle item dividers');
      for (const row of dividersOn) {
        assert.ok(row.includes('\x1b[2m'), 'item divider is dimmed');
        assert.ok(row.includes(mutedSgr), 'item divider uses borderMuted token');
        assert.ok(!row.includes(`${borderSgr}┈`), 'item divider does not inherit outer border color');
      }
    }

    workersPane.handleMouse({ type: 'wheel', wheelDelta: 1 });
    const linesOff = workersPane.render(44);
    for (const line of linesOff) assert.equal(visibleWidth(line), 44, plain(line));
    const bodyOff = linesOff.slice(3, -3);
    for (const row of bodyOff) assert.match(plain(row), /^┃ │ .* │$/);
    const dividersOff = bodyOff.filter(row => plain(row) === `┃ │ ${'┈'.repeat(38)} │`);
    assert.ok(dividersOff.length >= 3, 'active and expanded history workers both use subtle item dividers');
    for (const row of dividersOff) {
      assert.ok(row.includes('\x1b[2m') && row.includes(mutedSgr));
    }
  } finally {
    dock.dispose();
  }
});

test('createDockPane fallback itemDivider dims dashed worker dividers without leftRail', () => {
  const data = makeWorkersSnapshot();
  const pane = createDockPane('tasks', {
    language: 'ko', snapshotGetter: () => data, rows: () => 22, border: text => text,
  });
  const lines = pane.render(42);
  assert.equal(lines.length, 22);
  for (const line of lines) assert.equal(visibleWidth(line), 42, plain(line));
  assert.equal(plain(lines[2]), ' ├' + '─'.repeat(39) + '┤');
  assert.equal(plain(lines.at(-3)), ' ├' + '─'.repeat(39) + '┤');
  const body = lines.slice(3, -3);
  for (const row of body) assert.match(plain(row), /^ │ .* │$/);
  const dividers = body.filter(row => plain(row) === ` │ ${'┈'.repeat(37)} │`);
  assert.equal(dividers.length, 2);
  for (const row of dividers) assert.ok(row.includes('\x1b[2m'));
});
