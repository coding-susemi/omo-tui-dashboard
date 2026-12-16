import { renderFrame as todoFrame } from '../../todo/src/render.mjs';
import { renderFrame as collabFrame } from '../../coordination/src/render.mjs';
import { renderFrame as workFrame } from '../../dag/src/render.mjs';
import { truncateToWidth, visibleWidth } from './terminal-width.mjs';

function render(role, snapshot, options) {
  const { follow, scroll } = options;
  if (role === 'todo') {
    const frame = todoFrame(snapshot?.todo, { ...options, revealTarget: follow, completedExpanded: !follow });
    return { lines: frame.lines, position: frame.scroll, limit: Math.max(0, frame.bodyLines.length - frame.bodyRows) };
  }
  if (role === 'collab') {
    const data = snapshot?.collab ?? {};
    // A ledger from another session is not an advisor for this conversation.
    const advisor = data.advisorScope === 'global' ? null : data.advisor;
    const frame = collabFrame({ ...data, advisor }, { ...options, offset: scroll });
    return { lines: frame.lines, position: Math.min(scroll, frame.maxOffset), limit: frame.maxOffset };
  }
  const tasks = snapshot?.workers?.tasks ?? [];
  const runs = snapshot?.dag?.runs ?? [];
  const state = { tasks, runs, connected: Boolean(snapshot?.sessionId) };
  const runIndex = Math.max(0, runs.findIndex(run => run.nodes.some(node => node.state === 'running')));
  const node = runs[runIndex]?.nodes.find(item => item.state === 'running');
  const task = snapshot?.workers?.active?.find(item => item.status === 'running');
  const frame = workFrame(state, {
    ...options, view: role, runIndex, runningNodeId: node?.id, selectedNodeId: node?.id,
    runningTaskId: task?.id, selectedTaskId: task?.id, completedExpanded: !follow, dagCompletedExpanded: !follow,
  });
  return { lines: frame.text.split('\n'), position: frame.scroll, limit: frame.maxScroll };
}

function hasPendingCollabAsk(events) {
  if (!Array.isArray(events) || events.length === 0) return false;
  const settled = new Set();
  for (const event of events) {
    if (event?.kind === 'ask' && event.phase === 'reply' && event.ok !== null) settled.add(event.id);
  }
  for (const event of events) {
    if (event?.kind === 'ask' && event.phase !== 'reply' && event.ok === null && !settled.has(event.id)) {
      return true;
    }
  }
  return false;
}

export function paneNeedsTick(role, snapshot) {
  if (role === 'todo') return false;
  if (role === 'collab') return hasPendingCollabAsk(snapshot?.collab?.events);
  if (!snapshot?.sessionId) return false;
  if (role === 'tasks') {
    return Array.isArray(snapshot?.workers?.tasks) &&
      snapshot.workers.tasks.some(task => task?.status === 'running' && task.completedAt === undefined);
  }
  if (role === 'dag') {
    const runs = snapshot?.dag?.runs;
    if (!Array.isArray(runs)) return false;
    const activeRun = runs.find(run => run?.nodes?.some(node => node.state === 'running')) ?? runs[0];
    if (!activeRun) return false;
    const tasks = new Map((snapshot?.workers?.tasks ?? []).map(task => [task?.id, task]));
    return Boolean(activeRun.nodes?.some(node => node.state === 'running' ||
      (node.taskId && tasks.get(node.taskId)?.status === 'running')));
  }
  return false;
}

export const SPINNER_INTERVAL_MS = 125;

export function paneNeedsSpinner(role, snapshot) {
  return (role === 'tasks' || role === 'dag') && paneNeedsTick(role, snapshot);
}

export function dockNeedsSpinner(snapshot) {
  return paneNeedsSpinner('tasks', snapshot) || paneNeedsSpinner('dag', snapshot);
}

export function dockNeedsTick(snapshot) {
  return paneNeedsTick('collab', snapshot) || paneNeedsTick('tasks', snapshot) || paneNeedsTick('dag', snapshot);
}

// The standalone renderers own their scroll ranges, including pinned rows. Only
// consume wheel events; selection presses, motion and releases belong to Senpi.
export function createDockPane(role, context) {
  let manual, position = 0, origin = 0, direction, cache;
  return {
    invalidate() { cache = undefined; },
    resetFollow() {
      if (manual === undefined) return false;
      manual = undefined;
      position = 0;
      origin = 0;
      direction = undefined;
      cache = undefined;
      return true;
    },
    handleMouse(event) {
      if (event.type !== 'wheel') return;
      const delta = role === 'collab' ? -event.wheelDelta : event.wheelDelta;
      if (manual === undefined) {
        origin = position;
        direction = Math.sign(delta);
      }
      const next = (manual ?? position) + delta;
      const returning = direction * delta < 0 && direction * (next - origin) <= 0;
      manual = returning || (next <= 0 && origin === 0) ? undefined : Math.max(0, next);
      cache = undefined;
      return { handled: true, render: true };
    },
    render(columns) {
      const rows = context.rows();
      const snapshot = context.snapshotGetter();
      const tickMs = role === 'tasks' || role === 'dag' ? SPINNER_INTERVAL_MS : 1000;
      const tick = paneNeedsTick(role, snapshot) ? Math.floor(Date.now() / tickMs) : 0;
      if (cache?.snapshot === snapshot && cache?.columns === columns && cache?.rows === rows &&
          cache?.tick === tick) return cache.lines;
      const frame = render(role, snapshot, {
        columns, rows, fixed: true, dock: true, language: context.language, frame: tick,
        follow: manual === undefined, scroll: manual ?? 0,
      });
      position = frame.position;
      if (manual !== undefined) {
        // A resize or shorter snapshot can shrink the scrollable range.
        // The reverse gesture must still be able to reach the follow point.
        origin = Math.min(origin, frame.limit);
        manual = position;
      }
      // Each Herdr renderer reserves one column for ConPTY. Put the shared
      // border there, leaving the original one-cell header/footer inset intact.
      const edge = context.border('┃');
      const lines = frame.lines.map(line => edge + (visibleWidth(line) < columns
        ? line : truncateToWidth(line, columns - 1)));
      cache = { columns, rows, snapshot, tick, lines };
      return lines;
    },
  };
}
