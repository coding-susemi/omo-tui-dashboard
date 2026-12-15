import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { events } from './live-terminal.mjs';
import { sessionStatePath } from '../src/session-state.mjs';

const title = '현재 작업';
const active = view => view.text.includes(title) && view.text.includes('🚀');
const editorReady = view => view.lines.at(-1).includes('QA:') &&
  view.lines.at(-3) === '─'.repeat(view.cols) && view.lines.at(-5) === '─'.repeat(view.cols);
const summaryReady = view => view.lines.some(line => line.startsWith('Todo [1/3]') &&
  line.includes(title) && line.includes('DAG [0/1]') === (view.cols >= 80));
const empty = record => assert.deepEqual([record.activeListeners, record.activeTimers, record.activeOverlays], [0, 0, 0]);
const starts = records => records.filter(item => item.kind === 'start');
const stops = records => records.filter(item => item.kind === 'stop');

// Work in native grid columns, not UTF-16 offsets into the Korean transcript.
function row(v, y, left, right) {
  let text = '';
  for (let x = left; x < right; x++) {
    const c = v.cell(x, y);
    if (c.getWidth()) text += c.getChars() || ' ';
  }
  return text;
}

function dock(v, rich = false) {
  const width = Math.round(v.cols * 0.4625);
  const x = v.cols - width, mid = x + Math.floor(width / 2), y = Math.floor((v.rows - 1) / 2);
  if (v.cols < 120 || v.rows < 19 || !v.thumbAt(x - 1) || v.scrollbar || v.text.includes('[1 Todo]')) return false;
  if (row(v, y, x, v.cols) !== '┣' + '━'.repeat(mid - x - 1) + '╋' + '━'.repeat(v.cols - mid - 1)) return false;
  const panes = ['', '', '', ''];
  for (let i = 0; i < v.rows; i++) {
    const left = row(v, i, 0, x);
    if (/^(Todo|Workers|DAG|Collab) \[/.test(left) || (i < v.rows - 2 && left.includes('한글 조합 중 검색 호출 막기'))) return false;
    if ((i === v.rows - 5 || i === v.rows - 3) && left !== '─'.repeat(x)) return false;
    if (i === y) continue;
    if (v.cell(x, i).getChars() !== '┃' || v.cell(mid, i).getChars() !== '┃') return false;
    if ([1, y - 2, y + 2, v.rows - 2].includes(i) &&
        (row(v, i, x + 1, mid) !== '─'.repeat(mid - x - 1) ||
         row(v, i, mid + 1, v.cols) !== '─'.repeat(v.cols - mid - 1))) return false;
    const index = i < y ? 0 : 2;
    panes[index] += row(v, i, x + 1, mid) + '\n';
    panes[index + 1] += row(v, i, mid + 1, v.cols) + '\n';
  }
  return ['Todo', 'Collab', 'Workers', 'DAG'].every((name, i) => panes[i].includes(name)) &&
    (!rich || ['한글 조합 중', '조합 후', '모바일 입력', '순위 비교'].every((text, i) => panes[i].includes(text)));
}

const full = v => v.scrollbar && editorReady(v) && !v.text.includes('[1 Todo]') && !v.text.includes('alt+o dismiss');

function retired(end, start) {
  assert.equal(end.epoch, start.epoch, 'missing teardown for retired session');
  empty(end);
  const { listeners, resources, overlays, layouts } = end.observed;
  const retained = [
    ...listeners.filter(item => !item.released || item.deliveredAfterStop),
    ...resources.filter(item => !item.destroyed),
    ...overlays.filter(item => !item.released || item.attached),
    ...layouts.filter(item => !item.wrapped || !item.restored || item.attached),
  ];
  assert.deepEqual(retained, [], `Dashboard resource leak in ${end.epoch}: ${JSON.stringify(retained)}`);
  if (start.id === 'child') {
    assert.equal(resources.length + overlays.length + layouts.length, 0);
    return;
  }
  assert.ok(listeners.some(item => item.channel === 'config-watch:ready'), 'missing bus observations');
  assert.ok(resources.some(item => item.type === 'Timeout'), 'missing timer observations');
  assert.ok(resources.some(item => item.type === 'FSEVENTWRAP'), 'missing watcher observations');
  if (start.id === 'session-20261214-ko' || start.id === 'search-ko') {
    assert.ok(layouts.length > 0, 'missing native layout wrap/restore proof');
    assert.ok(overlays.every(item => item.kind === 'modal'), 'unexpected floating panel in fullscreen');
    if (start.id === 'search-ko') assert.equal(overlays.length, 0, 'split commands opened a modal');
  }
}

async function quit({ terminal, send, fixture }) {
  send('/qa quit\r');
  const exit = await terminal.exitWithin(10000);
  assert.equal(exit?.exitCode, 0, 'clean host exit');
  const log = events(fixture.root);
  const end = stops(log).at(-1);
  assert.equal(end.reason, 'quit');
  retired(end, starts(log).at(-1));
}

async function selection({ frame }, view, split = false) {
  const capture = (name, test, keys) => frame((split ? 'dock-' : '') + name,
    v => (split ? dock(v) : v.scrollbar) && test(v), keys);
  const y = view.lines.findIndex((line, i) => i > 1 && line.includes('Transcript'));
  assert.ok(y > 1);
  const x = view.lines[y].indexOf('Transcript');
  const mouse = (button, col) => `\x1b[<${button};${col + 1};${y + 1}M`;
  const selected = v => Boolean(v.cell(x + 2, y).isInverse());
  assert.equal(selected(view), false);
  await capture('selection', selected, mouse(0, x) + mouse(32, x + 8));
  await capture('focus-return', v => !selected(v), '\x1b[O\x1b[I');
  await capture('scroll-up', v => !v.text.includes('RenderQA') &&
    v.text.includes('Transcript') && active(v), '\x1b[<64;6;5M'.repeat(4));
  await capture('scroll-end', v => v.text.includes('RenderQA') &&
    v.text.includes('Transcript 54'), '\x1b[<65;6;5M'.repeat(10));
}

async function modes({ frame, resize, fixture }) {
  const state = () => JSON.parse(readFileSync(sessionStatePath(
    join(fixture.agent, 'herdr-dashboard/state/tui-modes'), 'session-20261214-ko')));
  await frame('cycle', v => v.text.includes('TUI mode: dashboard-summary') && active(v), '\x1bm');
  assert.equal(state().preset, 'dashboard-summary');
  await frame('standard-again', v => v.text.includes('TUI mode: standard'), '/tui-mode set standard\r');
  await frame('summary', v => v.text.includes('TUI mode: dashboard-summary') &&
    v.lines.some(line => line.includes(title) && line.includes('검증 그래프')) &&
    v.lines.some(line => line.includes('작업자 검토') && line.includes('Collab')), '/tui-mode set dashboard-summary\r');
  assert.equal(state().preset, 'dashboard-summary');
  const on = await frame('on', v => dock(v) && active(v), '\x1bo');
  await selection({ frame }, on, true);
  await frame('type', v => dock(v) && v.lines.at(-4).includes('draft-한글'), 'draft-한글');
  for (const [cols, rows] of [[119, 30], [79, 24], [80, 24], [120, 30], [144, 36], [60, 18], [180, 48], [144, 38]]) {
    await frame(`resize-${cols}x${rows}`, v => v.cols === cols && v.rows === rows && active(v) &&
      v.lines.at(-4).includes('draft-한글') && (cols >= 120 && rows >= 19 ? dock(v) : full(v) && summaryReady(v)),
    () => resize(cols, rows));
  }
  await frame('off', v => full(v) && summaryReady(v) && v.text.includes('draft-한글'), '\x1bo');
  await frame('clear-editor', v => !v.text.includes('draft-한글'), '\x15');
  await frame('prompt-panel', v => dock(v), '\x1bo');
  await frame('block', v => v.text.includes('Event handled: block') && full(v), '/qa block\r');
  await frame('resume', v => v.text.includes('Event handled: clear') && dock(v), '/qa clear\r');
  await frame('async', v => v.text.includes('Event handled: async') && dock(v), '/qa async\r');
  await frame('async-closed', v => v.records.at(-1).kind === 'clear' &&
    v.text.includes('Event handled: clear') && dock(v), '/qa clear\r');
  await frame('panel-closed', full, '\x1bo');
}

async function tabs({ frame }) {
  await frame('overlay-preset', v => full(v) && v.text.includes('TUI mode: overlay'), '/tui-mode set overlay\r');
  await frame('overlay', v => v.text.includes('[1 Todo]') && v.text.includes('1/3'), '\x1bg');
  await frame('workers', v => v.text.includes('[2 Workers]') && v.text.includes('running · 작업자 검토'), '2');
  await frame('worker-detail', v => v.text.includes('st_worker_01'), '\r');
  await frame('dag', v => v.text.includes('[3 DAG]') && v.text.includes('빌드 단계'), '3');
  await frame('collab', v => v.text.includes('[4 Collab]') && v.text.includes('협업 메시지'), '4');
  await frame('todo', v => v.text.includes('[1 Todo]'), '1');
  await frame('down', v => v.text.includes('2/3') && v.text.includes('› ▸ [ ] 한글 작업 필터'), '\x1b[B');
  await frame('expanded', v => v.text.includes('▾') && v.text.includes('검증 단계'), '\r');
  await frame('filter', v => v.text.includes('Esc clear'), '/');
  await frame('filtered', v => v.text.includes('1/1') && v.text.includes('Esc clear  / 한글 작업 필터'), '한글 작업 필터');
  await frame('filter-clear', v => v.text.includes('2/3') && !v.text.includes('Esc clear'), '\x1b');
  await frame('dismiss', v => !v.text.includes('[1 Todo]') && v.scrollbar, '\x1b');
  await frame('summary-restored', v => full(v) && summaryReady(v), '/tui-mode set dashboard-summary\r');
}

async function reloads({ frame }) {
  // Leave the layout wrapped to retire on every reload.
  await frame('reload-panel', v => dock(v), '\x1bo');
  for (let n = 1; n <= 10; n++) {
    const view = await frame(`reload-${n}`, v => starts(v.records).length === n + 1 &&
      v.text.includes(`QA:${starts(v.records).at(-1).epoch.slice(0, 6)}`) && dock(v) &&
      active(v) && v.text.includes('Reloaded keybindings') &&
      v.text.includes('quarantined mod "broken": QA_THROW'), '/reload\r');
    const records = view.records;
    assert.equal(stops(records).length, n);
    const end = stops(records).at(-1);
    assert.equal(end.reason, 'reload');
    retired(end, starts(records)[n - 1]);
    if (n === 1) assert.ok(end.observed.overlays.some(item => item.kind === 'modal'), 'missing modal ownership proof');
    assert.equal(starts(records).at(-1).activeListeners, starts(records)[0].activeListeners);
    assert.ok(starts(records)[0].activeListeners > 0);
  }
  await frame('reload-panel-off', v => full(v) && summaryReady(v), '\x1bo');
  const switched = await frame('session-switch', v => starts(v.records).at(-1)?.id === 'second' &&
    v.text.includes(`QA:${starts(v.records).at(-1).epoch.slice(0, 6)}`) &&
    v.text.includes('Workers [0/0]') && v.text.includes('작업 second') && !v.text.includes(title), '/qa switch\r');
  const end = stops(switched.records).at(-1);
  assert.equal(end.reason, 'resume');
  retired(end, starts(switched.records).at(-2));
}

export async function exerciseDashboard(driver) {
  const { frame } = driver;
  const initial = await frame('standard', v => active(v) && full(v) &&
    v.text.includes('Transcript') && v.text.includes('QA:'));
  await selection(driver, initial);
  await modes(driver);
  await tabs(driver);
  await frame('bad-preset', v => v.text.includes('Unknown TUI mode preset') && summaryReady(v), '/tui-mode set invalid\r');
  await frame('oled', v => v.text.includes('TUI theme: oled') && v.lines.some((line, i) =>
    line.startsWith('Todo [1/3]') && v.cell(0, i).getFgColor() === 0x7dd3fc), '/tui-mode theme oled\r');
  await frame('minimal', v => v.text.includes('TUI renderer: minimal') &&
    v.text.includes('[tui-modes:status]') && !v.text.includes('RenderQA'), '/tui-mode renderer minimal\r');
  await frame('ctrl-o', v => v.text.includes('EXPANDED_QA'), '\x0f');
  await reloads(driver);
  await quit(driver);
}

export async function exerciseChild(driver) {
  const child = await driver.frame('child', v => starts(v.records).at(-1)?.id === 'child' &&
    v.text.includes('Transcript 54 : child') && v.text.includes('QA:') && v.text.includes('작업 child') &&
    !/Workers|Collab|Todo \[|alt\+o dismiss/.test(v.text));
  empty(starts(child.records).at(-1));
  await quit(driver);
}

export async function exerciseFailure({ frame, resize, terminal }) {
  const view = await frame('quarantine', v => active(v) && v.text.includes('Workers [0/1]') &&
    starts(v.records).at(-1)?.id === 'session-20261214-ko' && v.records.at(-1).pid === terminal.pid);
  const epoch = starts(view.records).at(-1).epoch;
  assert.deepEqual(view.records.find(item => item.epoch === epoch && item.kind === 'ready').quarantined, ['broken']);
  await frame('abrupt-on', v => dock(v), '\x1bo');
  await frame('abrupt-shrink', v => editorReady(v) && summaryReady(v) && active(v) &&
    full(v), () => resize(79, 24));
  const exit = await terminal.terminate({ signal: 'SIGKILL' });
  assert.ok(exit?.cancelled && !exit.timedOut);
}

export async function recover(driver) {
  const { frame, terminal } = driver;
  const restored = await frame('restart', v => starts(v.records).at(-1)?.pid === terminal.pid &&
    dock(v) && active(v) && v.text.includes('Transcript 54'));
  assert.equal(starts(restored.records).at(-1).activeOverlays, 1);
  await frame('recovered', v => full(v) && summaryReady(v) &&
    v.text.includes('TUI panel: off'), '\x1bo');
  await quit(driver);
}

export async function exerciseSplit(driver) {
  const { frame, resize } = driver;
  const draft = '모바일에서도 같은 순서로 확인해 줘.';
  const summary = v => full(v) && v.lines.some(line => line.startsWith('Todo [6/17]'));
  await frame('split-standard', v => starts(v.records).at(-1)?.id === 'search-ko' && summary(v));
  await frame('split-command', v => dock(v, true), '/dashboard\r');
  await frame('split-shortcut-off', summary, '\x1bg');
  await frame('split-shortcut', v => dock(v, true), '\x1bg');
  await frame('split-command-off', summary, '/dashboard\r');
  await frame('split-panel', v => dock(v, true), '\x1bo');
  const split = await frame('split', v => v.cols === 160 && v.rows === 44 && dock(v, true) &&
    row(v, 40, 0, 86).includes(draft) && v.lines.some((_, y) => row(v, y, 0, 85).includes('요청 41')), draft);
  for (const [header, footer, start, end, folded] of [
    ['Todo [6/17]', 20, 86, 123, '▸ I. 재현 4/4'],
    ['Collab [9/11]', 20, 123, 160, '▸ 이전 흐름'],
    ['Workers [3/5]', 43, 86, 123, '▸ 기록 (3)'],
    ['DAG [2/8]', 43, 123, 160, '▸ 완료 2개'],
  ]) {
    assert.ok(row(split, footer === 20 ? 0 : 22, start, end).includes(header), header);
    assert.ok(row(split, footer, start, end).includes('Follow ON · LIVE'), header);
    assert.ok(split.text.includes(folded), folded);
  }
  assert.match(split.text, /Advisor ● on/);
  assert.match(split.text, /Subtasks \(1\)/);
  assert.ok(split.cell(89, 4).isStrikethrough());
  // Force a paint via an editor keystroke even when the wheel is contained at the top.
  const history = v => v.lines.slice(0, 36).map((_, y) => row(v, y, 0, 85)).join('\n');
  const before = history(split);
  await frame('split-wheel', v => dock(v) && v.lines.at(-4).includes(draft + '!') && history(v) === before,
    '\x1b[<64;95;6M!');
  // Every wheel gesture must change only the pointed pane's tracking state.
  for (const [role, col, line, button] of [
    ['todo', 95, 6, 65], ['collab', 130, 6, 64], ['workers', 95, 28, 65], ['dag', 130, 28, 65],
  ]) {
    const wheel = key => `\x1b[<${key};${col};${line}M`;
    const start = col < 124 ? 86 : 123;
    const footer = line < 22 ? 20 : 43;
    await frame(`split-wheel-${role}`, v => dock(v) && history(v) === before &&
      row(v, footer, start, start + 37).includes('Follow OFF') &&
      v.text.match(/Follow ON/g)?.length === 3, wheel(button));
    await frame(`split-follow-${role}`, v => dock(v) && history(v) === before &&
      v.text.match(/Follow ON/g)?.length === 4, wheel(button === 65 ? 64 : 65));
  }
  await frame('split-wheel-focus-off', v => dock(v) && history(v) === before &&
    v.text.match(/Follow ON/g)?.length === 3, '\x1b[<65;95;6M');
  await frame('split-chat-click-follow-on', v => dock(v) && history(v) === before &&
    v.text.match(/Follow ON/g)?.length === 4, '\x1b[<0;10;40M\x1b[<0;10;40m');
  await frame('split-wheel-key-off', v => dock(v) && history(v) === before &&
    v.text.match(/Follow ON/g)?.length === 3, '\x1b[<65;130;28M');
  await frame('split-chat-key-follow-on', v => dock(v) && v.lines.at(-4).includes(draft + '!?') &&
    v.text.match(/Follow ON/g)?.length === 4, '?');
  const y = split.lines.findIndex(line => line.includes('15:41:12.018'));
  assert.ok(y > 0, 'missing timestamp in chat');
  const x = Array.from({ length: 85 }, (_, i) => i).find(i => row(split, y, i, i + 12) === '15:41:12.018');
  assert.notEqual(x, undefined);
  const selected = v => Boolean(v.cell(x + 2, y).isInverse());
  await frame('split-drag', v => dock(v) && selected(v) && !v.cell(86, y).isInverse(),
    `\x1b[<0;${x + 1};${y + 1}M\x1b[<32;99;${y + 1}M`);
  // Cancel the gesture rather than releasing it into the host's copy-on-select path.
  await frame('split-focus', v => dock(v) && !selected(v), '\x1b[O\x1b[I');
  for (const [cols, rows] of [[119, 44], [120, 19], [160, 18], [160, 44]]) {
    await frame(`split-${cols}x${rows}`, v => v.cols === cols && v.rows === rows &&
      v.lines.at(-4).includes(draft + '!?') && (cols < 120 || rows < 19 ? summary(v) : dock(v)),
    () => resize(cols, rows));
  }
  await frame('split-clear', v => dock(v) && !v.lines.at(-4).includes(draft), '\x15');
  await quit(driver);
}
