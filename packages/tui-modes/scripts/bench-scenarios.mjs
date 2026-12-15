import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { latestStatus, readActivity } from '../../coordination/src/activity.mjs';
import { layers, normalizeRun } from '../../dag/src/model.mjs';
import { projectNativeTodo } from '../../todo/src/native-todo.mjs';
import { createDataSource } from '../src/sources.mjs';
import { createSummarySurface } from '../src/summary.mjs';
import {
  FROZEN_MS, dagRuns, renderSnapshot, todoBranch, writeActivityJsonl, writeTaskRecords,
} from './bench-fixtures.mjs';

export const SCENARIOS = ['todo-jsonl', 'task-data', 'dag-layering', 'coordination-jsonl', 'render-cache'];

async function benchTodoJsonl({ seed, iterations }) {
  const branch = todoBranch(seed);
  const hash = createHash('sha256');
  for (let i = 0; i < iterations; i++) hash.update(JSON.stringify(projectNativeTodo(branch)));
  return {
    counts: { entries: 2000, phases: 6, tasks: 150, projections: iterations },
    checksum: hash.digest('hex'),
  };
}

async function benchTaskData({ seed, iterations }) {
  const directory = mkdtempSync(join(tmpdir(), 'tui-bench-task-'));
  let source;
  try {
    const stateDir = join(directory, 'state');
    const files = writeTaskRecords(stateDir, seed);
    const manager = {
      getSessionFile: () => join(directory, 'session.jsonl'),
      getSessionId: () => 'bench-session', getLeafId: () => 'bench-leaf',
      getBranch: async () => [], getFullBranch: async () => [],
    };
    source = createDataSource({
      cwd: directory, taskStateDir: stateDir, agentDir: directory, env: {}, host: {},
      now: () => FROZEN_MS, language: 'en',
      ctx: { hasUI: true, mode: 'tui', sessionManager: manager, ui: {} },
      pi: { events: { on: () => () => {} } },
    });
    await source.start();
    const hash = createHash('sha256');
    let snapshot;
    for (let i = 0; i < iterations; i++) {
      await source.refresh();
      snapshot = source.snapshot();
      const projection = snapshot.workers.roots.map(task => [task.id, task.status, task.reasoningEffort ?? null, task.description ?? null]);
      hash.update(JSON.stringify(projection));
    }
    const roots = snapshot.workers.roots;
    return {
      counts: {
        files, roots: roots.length, active: snapshot.workers.active.length,
        history: snapshot.workers.history.length,
        fallbackEfforts: roots.filter(task => task.reasoningEffort).length, refreshes: iterations,
      },
      checksum: hash.digest('hex'),
    };
  } finally {
    source?.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function benchDagLayering({ seed, iterations }) {
  const runs = dagRuns(seed).map(spec => normalizeRun(spec.raw));
  const hash = createHash('sha256');
  let cycleRuns = 0;
  let totalLayers = 0;
  for (let iteration = 0; iteration < iterations; iteration++) {
    for (const run of runs) {
      try {
        const result = layers(run, 'en');
        if (iteration === 0) totalLayers += result.length;
        hash.update(JSON.stringify([run.id, result]));
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        if (iteration === 0) cycleRuns++;
        hash.update(JSON.stringify([run.id, 'cycle', error.message]));
      }
    }
  }
  return {
    counts: {
      runs: runs.length, nodes: runs.reduce((sum, run) => sum + run.nodes.length, 0),
      cycles: cycleRuns, layers: totalLayers, passes: iterations,
    },
    checksum: hash.digest('hex'),
  };
}

async function benchCoordinationJsonl({ seed, iterations }) {
  const directory = mkdtempSync(join(tmpdir(), 'tui-bench-collab-'));
  try {
    const path = writeActivityJsonl(directory, seed);
    const hash = createHash('sha256');
    let events = [];
    for (let i = 0; i < iterations; i++) {
      events = readActivity(path, { session: 'bench-session' });
      hash.update(JSON.stringify([events, latestStatus(events)]));
    }
    return {
      counts: {
        lines: 8000, events: events.length,
        statusEvents: events.filter(event => event.kind === 'status').length, reads: iterations,
      },
      checksum: hash.digest('hex'),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function benchRenderCache({ seed, iterations }) {
  const ui = {
    statuses: new Map(), widgets: new Map(),
    setStatus(key, text) { if (text === undefined) this.statuses.delete(key); else this.statuses.set(key, text); },
    setWidget(key, factory) { if (factory === undefined) this.widgets.delete(key); else this.widgets.set(key, factory); },
    setFooter() {},
  };
  const tui = { terminal: { columns: 80, rows: 24 }, requestRender() {} };
  const surface = createSummarySurface({
    ctx: { ui }, config: { preset: 'dashboard-summary' }, language: 'en',
    theme: { fg: (token, text) => token === 'accent' ? `\x1b[36m${text}\x1b[0m` : `\x1b[90m${text}\x1b[0m` },
  });
  const hash = createHash('sha256');
  const frames = 500;
  let rows = 0;
  try {
    const component = ui.widgets.get('tui-modes-summary')(tui);
    for (let iteration = 0; iteration < iterations; iteration++) {
      for (let frame = 0; frame < frames; frame++) {
        if (frame > 0 && frame % 125 === 0) surface.update(renderSnapshot(seed, frame / 125));
        const columns = 60 + Math.floor(frame * 121 / frames);
        const lines = component.render(columns);
        rows += lines.length;
        hash.update(JSON.stringify([frame, columns, lines]));
      }
    }
  } finally {
    surface.dispose();
  }
  return {
    counts: { frames: frames * iterations, minColumns: 60, maxColumns: 180, widths: 121, rows },
    checksum: hash.digest('hex'),
  };
}

export const BENCHMARKS = {
  'todo-jsonl': benchTodoJsonl,
  'task-data': benchTaskData,
  'dag-layering': benchDagLayering,
  'coordination-jsonl': benchCoordinationJsonl,
  'render-cache': benchRenderCache,
};
