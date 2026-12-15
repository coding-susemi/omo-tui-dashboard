import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { events } from './live-terminal.mjs';
import { sessionStatePath } from '../src/session-state.mjs';

const panel = 'alt+o dismiss';
const title = '현재 작업';
const active = view => view.text.includes(title) && view.text.includes('🚀');
const editorReady = view => view.lines.at(-1).includes('QA:') &&
  view.lines.at(-3) === '─'.repeat(view.cols) && view.lines.at(-5) === '─'.repeat(view.cols);
const summaryReady = view => view.lines.some(line => line.startsWith('Todo [1/3]') &&
  line.includes(title) && line.includes('DAG [0/1]') === (view.cols >= 80));
const empty = record => assert.deepEqual([record.activeListeners, record.activeTimers, record.activeOverlays], [0, 0, 0]);
const starts = records => records.filter(item => item.kind === 'start');
const stops = records => records.filter(item => item.kind === 'stop');

function retired(end, start) {
  assert.equal(end.epoch, start.epoch, 'missing teardown for retired session');
  empty(end);
  const { listeners, resources, overlays } = end.observed;
  const retained = [
    ...listeners.filter(item => !item.released || item.deliveredAfterStop),
    ...resources.filter(item => !item.destroyed),
    ...overlays.filter(item => !item.released || item.attached),
  ];
  assert.deepEqual(retained, [], `Dashboard resource leak in ${end.epoch}: ${JSON.stringify(retained)}`);
  if (start.id === 'child') {
    assert.equal(resources.length + overlays.length, 0);
    return;
  }
  assert.ok(listeners.some(item => item.channel === 'config-watch:ready'), 'missing bus observations');
  assert.ok(resources.some(item => item.type === 'Timeout'), 'missing timer observations');
  assert.ok(resources.some(item => item.type === 'FSEVENTWRAP'), 'missing watcher observations');
  if (start.activeOverlays || end.reason === 'reload') {
    assert.ok(overlays.some(item => item.kind === 'panel'), 'missing panel ownership proof');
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

async function selection({ frame }, view) {
  const y = view.lines.findIndex((line, i) => i > 1 && line.includes('Transcript'));
  assert.ok(y > 1);
  const x = view.lines[y].indexOf('Transcript');
  const mouse = (button, col) => `\x1b[<${button};${col + 1};${y + 1}M`;
  const selected = v => Boolean(v.cell(x + 2, y).isInverse());
  assert.equal(selected(view), false);
  await frame('selection', selected, mouse(0, x) + mouse(32, x + 8));
  await frame('focus-return', v => !selected(v) && v.scrollbar, '\x1b[O\x1b[I');
  await frame('scroll-up', v => v.scrollbar && !v.text.includes('RenderQA') &&
    v.text.includes('Transcript') && active(v), '\x1b[<64;6;5M'.repeat(4));
  await frame('scroll-end', v => v.scrollbar && v.text.includes('RenderQA') &&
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
  await frame('on', v => v.text.includes(panel), '\x1bo');
  await frame('type', v => v.text.includes(panel) && v.text.includes('draft-한글'), 'draft-한글');
  for (const [cols, rows] of [[119, 30], [79, 24], [80, 24], [120, 30], [144, 36], [60, 18], [180, 48], [144, 38]]) {
    await frame(`resize-${cols}x${rows}`, v => editorReady(v) && summaryReady(v) && active(v) &&
      v.lines.at(-4).includes('draft-한글') && v.text.includes(panel) === (cols >= 120) &&
      (cols >= 120 || v.scrollbar), () => resize(cols, rows));
  }
  await frame('off', v => !v.text.includes(panel) && v.scrollbar && v.text.includes('draft-한글'), '\x1bo');
  await frame('clear-editor', v => !v.text.includes('draft-한글'), '\x15');
  await frame('prompt-panel', v => v.text.includes(panel), '\x1bo');
  await frame('block', v => v.text.includes('Event handled: block') && !v.text.includes(panel), '/qa block\r');
  await frame('resume', v => v.text.includes('Event handled: clear') && v.text.includes(panel), '/qa clear\r');
  await frame('async', v => v.text.includes('Event handled: async') && v.text.includes(panel), '/qa async\r');
  await frame('async-closed', v => v.records.at(-1).kind === 'clear' &&
    v.text.includes('Event handled: clear') && v.text.includes(panel), '/qa clear\r');
  await frame('panel-closed', v => !v.text.includes(panel) && v.scrollbar, '\x1bo');
}

async function tabs({ frame }) {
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
}

async function reloads({ frame }) {
  // Leave a real mounted overlay to retire on every reload.
  await frame('reload-panel', v => v.text.includes(panel), '\x1bo');
  for (let n = 1; n <= 10; n++) {
    const view = await frame(`reload-${n}`, v => starts(v.records).length === n + 1 &&
      v.text.includes(`QA:${starts(v.records).at(-1).epoch.slice(0, 6)}`) && summaryReady(v) &&
      v.text.includes(panel) && v.text.includes('Reloaded keybindings') &&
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
  await frame('reload-panel-off', v => !v.text.includes(panel) && v.scrollbar, '\x1bo');
  const switched = await frame('session-switch', v => starts(v.records).at(-1)?.id === 'second' &&
    v.text.includes(`QA:${starts(v.records).at(-1).epoch.slice(0, 6)}`) &&
    v.text.includes('Workers [0/0]') && v.text.includes('작업 second') && !v.text.includes(title), '/qa switch\r');
  const end = stops(switched.records).at(-1);
  assert.equal(end.reason, 'resume');
  retired(end, starts(switched.records).at(-2));
}

export async function exerciseDashboard(driver) {
  const { frame } = driver;
  const initial = await frame('standard', v => active(v) && v.scrollbar && !v.text.includes(panel) &&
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
  await frame('abrupt-on', v => v.text.includes(panel), '\x1bo');
  await frame('abrupt-shrink', v => editorReady(v) && summaryReady(v) && active(v) &&
    v.scrollbar && !v.text.includes(panel), () => resize(79, 24));
  const exit = await terminal.terminate({ signal: 'SIGKILL' });
  assert.ok(exit?.cancelled && !exit.timedOut);
}

export async function recover(driver) {
  const { frame, terminal } = driver;
  const restored = await frame('restart', v => starts(v.records).at(-1)?.pid === terminal.pid &&
    summaryReady(v) && v.text.includes(panel) && v.text.includes('Transcript 54'));
  assert.equal(starts(restored.records).at(-1).activeOverlays, 1);
  await frame('recovered', v => !v.text.includes(panel) && v.scrollbar &&
    v.text.includes('TUI panel: off'), '\x1bo');
  await quit(driver);
}
