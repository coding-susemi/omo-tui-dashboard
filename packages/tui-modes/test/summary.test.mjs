import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { width, workersSections } from '../../dag/src/render.mjs';
import { projectNativeTodo } from '../../todo/src/native-todo.mjs';
import { getPresetNames } from '../src/presets.mjs';
import { createSummarySurface, renderStatusLine, renderSummaryLines } from '../src/summary.mjs';

const title = '\x1b[31m한글👩‍💻\x1b[0m\n작업\t확인\u202e ' + '전체 보고서 검토 '.repeat(12);
const todo = todos => projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state', data: { todos } }]);
const runs = [{ name: 'Build\x1b[2J', status: 'running', nodes: [
  { state: 'completed' }, { state: 'running', taskId: 'linked' }, { state: 'pending' },
] }];
const tasks = [
  { id: 'linked', status: 'running' }, { id: 'old', status: 'completed' },
  { id: 'live', status: 'running', description: 'Compile\x1b]0;title\x07' },
];
const snapshot = {
  sessionId: 'own',
  todo: todo([{ content: 'Closed', status: 'completed' }, { content: 'Dropped', status: 'abandoned' },
    { content: title, status: 'in_progress' }, { content: 'Later' }]),
  workers: { tasks, ...workersSections({ tasks, runs }) }, dag: { runs },
  collab: { status: { state: 'connected' }, events: [
    { kind: 'ask', id: 'a', ok: null }, { kind: 'ask', id: 'a', phase: 'reply', ok: true },
    { kind: 'ask', id: 'b', ok: null },
  ], advisor: { state: 'on' }, advisorScope: 'session' },
};

test('status keeps counts ahead of a long title, even before the first wide grapheme fits', () => {
  assert.match(renderStatusLine(snapshot, { width: 180 }), /2\/4.*1\/2.*1\/3.*1\/2.*한글👩‍💻/u);
  assert.match(renderStatusLine(snapshot, { width: 10 }), /2\/4/);
});

test('standard counts closed todos, eligible roots, nodes and paired collaboration asks separately', () => {
  const [todoRow, workers, dag, collab] = renderSummaryLines(snapshot, { width: 100 });
  assert.match(todoRow, /Todo.*2\/4.*한글👩‍💻/u);
  assert.match(workers, /Workers.*1\/2.*Compile/);
  assert.match(dag, /DAG.*1\/3.*Build/);
  assert.match(collab, /Collab.*1\/2.*LIVE.*Advisor/);
});

test('waiting for a native Todo is not an explicit clear or a previous target', () => {
  const waiting = renderSummaryLines({ ...snapshot, todo: projectNativeTodo([]) })[0];
  const cleared = renderSummaryLines({ ...snapshot, todo: todo([]) })[0];
  assert.match(waiting, /WAITING/);
  assert.doesNotMatch(waiting, /0\/0|한글/);
  assert.match(cleared, /0\/0/);
  assert.doesNotMatch(cleared, /WAITING|한글/);
});

test('unpublished or malformed counts stay unknown rather than showing zeroes or unsafe text', () => {
  for (const state of [undefined, { todo: projectNativeTodo([]), workers: { roots: [] },
    dag: { runs: [] }, collab: { status: null, events: [] } },
  { ...snapshot, todo: { counts: { total: -1 } }, workers: {}, dag: {}, collab: {} }]) {
    const rows = renderSummaryLines(state);
    assert.equal(rows.length, 4);
    assert.match(rows[0], /WAITING|ERROR/);
    assert.doesNotMatch(rows.join(' '), /0\/0|undefined|-1/);
  }
});

test('every summary and status fits the terminal without leaking controls or partial ZWJ sequences', () => {
  const columns = [1, 10, 24, ...Array.from({ length: 141 }, (_, i) => i + 40)];
  for (const widthLimit of columns) {
    const status = renderStatusLine(snapshot, { width: widthLimit });
    const rows = getPresetNames().flatMap(preset => renderSummaryLines(snapshot, { preset, width: widthLimit }));
    for (const row of [status, ...rows]) {
      assert.ok(width(row) <= widthLimit, `${widthLimit}: ${row}`);
      assert.doesNotMatch(row, /[\x00-\x1f\x7f-\x9f\u202e]|👩(?!‍💻)|(?<!👩‍)💻/u);
    }
  }
});

test('mixed Korean titles reserve two cells for each wide cluster in status and widget rows', () => {
  // Independent fixture oracle: only these known pairs and Hangul are wide; ASCII and the ellipsis occupy one cell.
  for (const glyph of ['𛀀', '𛀁', '🈂', '🈂︎', '㊗️', '👩‍💻', 'ﾊﾟ', '☰', '\u{18e00}', '𠮷']) {
    const cells = line => [...line.replaceAll(glyph, 'XX').replace(/\p{Script=Hangul}/gu, 'XX')].length;
    const state = { ...snapshot, todo: todo([{ content: `한글 작업 검토 완료 \x1b[31m${glyph}\x1b[0m ${'a'.repeat(100)}` }]) };
    const row = renderSummaryLines(state, { width: 40 })[0];
    const status = renderStatusLine(state, { width: 80 });
    assert.ok(row.includes(glyph) && status.includes(glyph), glyph);
    assert.deepEqual([cells(row), cells(status)], [40, 80], glyph);
    const repeated = { ...snapshot, todo: todo([{ content: glyph.repeat(40) }]) };
    const clipped = renderSummaryLines(repeated, { width: 40 })[0];
    assert.ok(clipped.includes(glyph.repeat(13)) && cells(clipped) <= 40, clipped);
  }
});

test('row and status clipping budget every spacing cell without splitting a cluster', () => {
  // pi-tui budgets leave 27 and 35 title cells respectively, excluding the ellipsis.
  for (const [cluster, rowFit, statusFit] of [
    ['का', 13, 17], ['กำ', 13, 17], ['ກຳ', 13, 17], ['क्ष', 13, 17], ['क्षि', 9, 11], ['क्ष्मि', 6, 8],
    ['漢\u{16ff0}', 9, 11], ['字\u{16ff1}', 9, 11], ['e\u0301', 27, 35], ['🧑🏽‍🚀', 13, 17],
  ]) {
    const state = { ...snapshot, todo: todo([{ content: cluster.repeat(50) }]) };
    const row = renderSummaryLines(state, { width: 40 })[0];
    const status = renderStatusLine(state, { width: 80 });
    assert.equal(row.slice(row.indexOf(cluster)), cluster.repeat(rowFit) + '…', cluster);
    assert.equal(status.slice(status.indexOf(cluster)), cluster.repeat(statusFit) + '…', cluster);
  }
});

test('each density preserves its content budget and yields one row in a short terminal', () => {
  for (const [preset, expected] of [['minimal', 1], ['compact', 2], ['standard', 4],
    ['dashboard-summary', 2], ['overlay', 4], ['side-panel', 4]]) {
    const lines = height => renderSummaryLines(snapshot, { width: 80, height, preset });
    assert.equal(lines(18).length, expected, preset);
    assert.equal(lines(17).length, 1, preset);
    assert.match(lines(17)[0], /2\/4/, preset);
  }
});

test('dashboard stacks below 80 and starts both right cells at the 55% split', () => {
  const dashboard = columns => renderSummaryLines(snapshot, { preset: 'dashboard-summary', columns, rows: 24 });
  assert.deepEqual(dashboard(10).map(row => row.match(/\d+\/\d+/)?.[0]), ['2/4', '1/2', '1/3', '1/2']);
  assert.deepEqual(dashboard(79).map(row => row.split(' ')[0]), ['Todo', 'Workers', 'DAG', 'Collab']);
  for (const [columns, start] of [[80, 44], [120, 66], [180, 99]]) {
    const [first, second] = dashboard(columns);
    assert.equal(width(first.split('DAG')[0]), start);
    assert.equal(width(second.split('Collab')[0]), start);
    assert.match(first, /한글👩‍💻.*DAG.*1\/3/u);
    assert.match(second, /Workers.*Collab.*1\/2/);
  }
});

function host() {
  const ui = {
    statuses: new Map(), widgets: new Map(), footer: 'native',
    setStatus(key, text) {
      if (text === undefined) this.statuses.delete(key);
      else this.statuses.set(key, text);
    },
    setWidget(key, factory, options) {
      if (factory === undefined) this.widgets.delete(key);
      else this.widgets.set(key, { factory, ...options });
    },
    setFooter(factory) { this.footer = factory; },
  };
  const tui = { terminal: { columns: 80, rows: 24 }, requestRender() { this.dirty = true; } };
  return { ctx: { ui }, ui, tui };
}

test('native mode hands off the terminal once and updates the mounted widget and status in place', () => {
  const { ctx, ui, tui } = host();
  const received = [];
  const surface = createSummarySurface({ ctx, config: { preset: 'compact' }, onTui: value => received.push(value) });
  const widget = ui.widgets.get('tui-modes-summary');
  assert.equal(widget.placement, 'aboveEditor');
  const component = widget.factory(tui);
  surface.update(snapshot);
  assert.deepEqual(received, [tui]);
  assert.equal(ui.widgets.get('tui-modes-summary'), widget);
  assert.equal(tui.dirty, true);
  assert.match(ui.statuses.get('tui-modes'), /2\/4/);
  assert.match(component.render(80).join('\n'), /한글/);
  assert.equal(ui.footer, 'native');
  surface.dispose();
  assert.equal(ui.footer, 'native');
  assert.equal(ui.statuses.size, 0);
  assert.equal(ui.widgets.size, 0);
});

test('failed terminal handoff rolls back registration without touching the previous footer', () => {
  const { ctx, ui, tui } = host();
  const register = ui.setWidget.bind(ui);
  ui.setWidget = (key, factory, placement) => {
    register(key, factory, placement);
    factory?.(tui);
  };
  const onTui = () => { throw new Error('interrupted'); };
  assert.throws(() => createSummarySurface({ ctx, config: { footerMode: 'replace' }, onTui }), /interrupted/);
  assert.equal(ui.widgets.size, 0);
  assert.equal(ui.statuses.size, 0);
  assert.equal(ui.footer, 'native');
});

test('component caches only the current geometry, data and theme, rebuilding colors on invalidate', () => {
  const { ctx, ui, tui } = host();
  const surface = createSummarySurface({ ctx, config: { preset: 'dashboard-summary' } });
  let ink = '\x1b[36m';
  const component = ui.widgets.get('tui-modes-summary').factory(tui, { fg: (_, text) => `${ink}${text}\x1b[0m` });
  surface.update(snapshot);
  const rows = component.render(80);
  assert.equal(component.render(80), rows);
  assert.match(rows[0], /\x1b\[36m/);
  ink = '\x1b[34m';
  component.invalidate();
  assert.match(component.render(80)[0], /\x1b\[34m/);
  ink = '\x1b[32m';
  surface.update(snapshot, 2);
  assert.match(component.render(80)[0], /\x1b\[32m/);
  assert.equal(component.render(79).length, 4);
  tui.terminal.rows = 17;
  assert.equal(component.render(79).length, 1);
  surface.update({ ...snapshot, todo: todo([{ content: 'Next' }]) });
  assert.match(stripVTControlCharacters(component.render(79)[0]), /0\/1.*Next/);
  surface.dispose();
});

test('replacement footer follows data, restores the built-in once and ignores late updates after disposal', () => {
  const { ctx, ui, tui } = host();
  const surface = createSummarySurface({ ctx, config: { footerMode: 'replace' } });
  const footer = ui.footer(tui);
  surface.update(snapshot);
  assert.match(footer.render(24)[0], /2\/4/);
  surface.dispose();
  assert.equal(ui.footer, undefined);
  ui.footer = 'successor';
  ui.setStatus('tui-modes', 'successor');
  surface.update(snapshot);
  surface.dispose();
  assert.equal(ui.footer, 'successor');
  assert.equal(ui.statuses.get('tui-modes'), 'successor');
  assert.deepEqual(footer.render(80), []);
});
