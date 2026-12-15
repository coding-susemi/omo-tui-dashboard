import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workersSections } from '../../dag/src/render.mjs';
import { projectNativeTodo } from '../../todo/src/native-todo.mjs';

export const FROZEN_MS = Date.UTC(2026, 11, 14, 0, 0, 0);
export const stamp = seconds => new Date(FROZEN_MS + seconds * 1000).toISOString();

export function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = (rng, items) => items[Math.floor(rng() * items.length)];

export function todoBranch(seed) {
  const rng = createRng(seed);
  const words = ['한글', 'alpha', 'βeta', 'delta', '검토'];
  const statuses = ['pending', 'in_progress', 'completed', 'abandoned'];
  const entries = [];
  for (let i = 0; i < 2000; i++) {
    if (i % 200 === 199) {
      const tasks = i === 1999
        ? Array.from({ length: 150 }, (_, n) => ({
          content: `Task ${String(n).padStart(3, '0')} ${pick(rng, words)}`,
          status: n === 0 ? 'in_progress' : pick(rng, statuses),
        }))
        : [{ content: `Checkpoint ${i}`, status: 'pending' }];
      entries.push({
        id: `entry-${i}`, type: 'custom', customType: 'senpi.todo-state',
        data: { phases: Array.from({ length: 6 }, (_, p) => ({ name: `Phase ${p + 1}`, tasks: tasks.slice(p * 25, p * 25 + 25) })) },
      });
    } else if (i % 2 === 0) {
      entries.push({ type: 'message', message: { role: 'assistant', content: `note ${i}` } });
    } else {
      entries.push({ type: 'message', message: { role: 'toolResult', toolName: 'todo', isError: true, details: { todos: [] } } });
    }
  }
  return entries;
}

export function writeTaskRecords(directory, seed) {
  const rng = createRng(seed);
  const taskDir = join(directory, 'tasks');
  mkdirSync(taskDir, { recursive: true });
  const efforts = ['low', 'medium', 'high'];
  const statuses = ['pending', 'running', 'completed'];
  const count = 220;
  for (let i = 0; i < count; i++) {
    const id = `st_bench_${String(i).padStart(3, '0')}`;
    const raw = {
      task_id: id, parent_session_id: 'bench-session', fallbackEffort: efforts[i % efforts.length],
      status: i % 11 === 0 ? 'failed' : pick(rng, statuses),
      description: `Worker ${i} ${pick(rng, ['alpha', 'beta', '감마'])}`,
      created_at: stamp(i), updated_at: stamp(i + 1),
      ...(i % 4 === 0 ? { live_progress: { activity: `working ${i}`, turns: i % 7 } } : {}),
    };
    writeFileSync(join(taskDir, `${id}.json`), JSON.stringify(raw));
  }
  return count;
}

export function dagRuns(seed) {
  const rng = createRng(seed);
  const specs = [
    { id: 'chain-120', nodes: 120, cycle: false, width: 0 },
    { id: 'wide-180', nodes: 180, cycle: false, width: 20 },
    { id: 'wide-240', nodes: 240, cycle: false, width: 20 },
    { id: 'wide-320', nodes: 320, cycle: false, width: 20 },
    { id: 'wide-400', nodes: 400, cycle: false, width: 25 },
    { id: 'wide-500', nodes: 500, cycle: false, width: 25 },
    { id: 'cycle-150', nodes: 150, cycle: true, width: 0 },
    { id: 'cycle-450', nodes: 450, cycle: true, width: 0 },
  ];
  return specs.map((spec, index) => {
    const nodes = Array.from({ length: spec.nodes }, (_, i) => ({
      id: `n${i}`, label: `${pick(rng, ['Node', 'Task', '작업', 'Stage'])} ${i}`, state: 'pending',
      ...(i % 17 === 0 ? { task_id: `st_${i}` } : {}),
    }));
    const edges = [];
    if (spec.width) {
      for (let i = 0; i < spec.nodes; i++) {
        const nextStart = (Math.floor(i / spec.width) + 1) * spec.width;
        if (nextStart >= spec.nodes) continue;
        edges.push({ from: `n${i}`, to: `n${nextStart + (i % spec.width)}` });
        const neighbor = nextStart + ((i + 1) % spec.width);
        if (neighbor < spec.nodes && (i + index + Math.floor(rng() * 3)) % 3 === 0) {
          edges.push({ from: `n${i}`, to: `n${neighbor}` });
        }
      }
    } else {
      for (let i = 0; i + 1 < spec.nodes; i++) {
        edges.push({ from: `n${i}`, to: `n${i + 1}` });
        if (i + 2 < spec.nodes && (i + Math.floor(rng() * 3)) % 5 === 0) edges.push({ from: `n${i}`, to: `n${i + 2}` });
      }
    }
    if (spec.cycle) edges.push({ from: `n${spec.nodes - 1}`, to: 'n0' });
    return { ...spec, raw: { run_id: spec.id, name: `Run ${spec.id}`, status: 'running',
      created_at: stamp(index), updated_at: stamp(index + 1), nodes, edges } };
  });
}

export function writeActivityJsonl(directory, seed) {
  const rng = createRng(seed);
  const kinds = ['ask', 'notify', 'inspect', 'repair', 'advisor', 'status'];
  const lines = [];
  for (let i = 0; i < 8000; i++) {
    const kind = kinds[i % kinds.length];
    lines.push(JSON.stringify({
      v: 1, id: `evt-${i}`, ts: stamp(i % 600), kind,
      ...(kind === 'ask' && i % 2 === 0 ? { phase: 'reply' } : {}),
      from: `worker-${i % 13}`, to: i % 3 === 0 ? null : `lead-${i % 5}`,
      summary: `Event ${i} ${pick(rng, ['alpha', 'beta', '감마', 'delta'])}`,
      session: i % 5 === 0 ? 'other-session' : 'bench-session',
      ok: kind === 'status' ? null : i % 4 === 0 ? false : true,
    }));
  }
  const path = join(directory, 'coordination-activity.jsonl');
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
}

export function renderSnapshot(seed, variant = 0) {
  const rng = createRng(seed + variant * 7919);
  const words = ['작업 검토', 'Compile release', 'DAG sync', '한글 제목 👩‍💻', 'Verify outputs', 'Advisor reply'];
  const todos = Array.from({ length: 48 }, (_, i) => ({
    content: `${pick(rng, words)} ${i} ${'x'.repeat(i % 17)}`,
    status: i === 0 ? 'in_progress' : pick(rng, ['pending', 'completed', 'abandoned', 'pending']),
  }));
  const todo = projectNativeTodo([{ type: 'custom', customType: 'senpi.todo-state', data: { todos } }]);
  const tasks = Array.from({ length: 24 }, (_, i) => ({
    id: `w${i}`, status: pick(rng, ['running', 'completed', 'failed', 'pending']),
    description: `${pick(rng, words)} ${i}`, reasoningEffort: pick(rng, ['low', 'medium', 'high']),
  }));
  const runs = [{
    id: 'run-1', name: 'Build pipeline', status: 'running',
    nodes: Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, state: pick(rng, ['completed', 'running', 'pending']) })), edges: [],
  }];
  const events = Array.from({ length: 18 }, (_, i) => ({
    kind: i % 3 === 0 ? 'ask' : 'status', id: `evt-${i % 7}`, ok: i % 4 === 0 ? null : true,
    ...(i % 3 === 0 && i % 2 === 0 ? { phase: 'reply' } : {}),
    ts: stamp(i), from: 'lead', summary: `event ${i}`,
  }));
  return {
    sessionId: 'bench-session', todo,
    workers: { tasks, ...workersSections({ tasks, runs }) },
    dag: { runs },
    collab: { status: { state: 'connected' }, events, advisor: { state: 'on' }, advisorScope: 'session' },
  };
}
