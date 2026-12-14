import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDataSource, resolveTaskStateDir } from '../src/sources.mjs';

const channel = 'senpi:extension-rpc-event';
const api = Symbol.for('omo.agent-coordination.api.v1');
const ready = Symbol.for('omo.agent-coordination.api-ready.v1');
const advisor = Symbol.for('omo.oracle-advisor.v1');
const entry = content => ({ type: 'custom', customType: 'senpi.todo-state', data: { todos: [{ content }] } });
const run = { runId: 'build', status: 'running', schemaVersion: 1, parentSessionId: 'own',
  nodes: [{ id: 'compile', taskId: 'st_build', state: 'running' }], edges: [] };

function fixture(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'tui-sources-'));
  const events = new EventEmitter();
  const manager = { getSessionId: () => 'own', getLeafId: () => 'selected', getBranch: async () => [] };
  const host = {};
  const source = createDataSource({ cwd, taskStateDir: cwd, agentDir: cwd, env: {}, host,
    pi: { events }, ctx: { hasUI: true, mode: 'tui', sessionManager: manager }, ...options });
  t.after(() => {
    source.dispose();
    rmSync(cwd, { recursive: true, force: true });
    assert.equal(events.listenerCount(channel), 0);
  });
  const save = (file, data) => {
    const path = join(cwd, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const send = (name, data, session = 'own') => events.emit(channel, { name, data: { parent_session_id: session, ...data } });
  return { cwd, events, manager, host, source, save, send };
}

test('task store selects the exact project, then local and explicit overrides in priority order', t => {
  const { cwd: agentDir } = fixture(t);
  const cwd = join(agentDir, 'project');
  const hash = createHash('sha256').update(cwd).digest('hex').slice(0, 12);
  const project = join(agentDir, 'projects', `project-${hash}`, 'senpi-task');
  const local = join(cwd, '.omo', 'senpi-task');
  const env = {};
  const options = { env, cwd, agentDir };
  mkdirSync(join(agentDir, 'projects', 'project-000000000000', 'senpi-task'), { recursive: true });
  assert.equal(resolveTaskStateDir(options), local);
  mkdirSync(project, { recursive: true });
  assert.equal(resolveTaskStateDir(options), project);
  mkdirSync(local, { recursive: true });
  assert.equal(resolveTaskStateDir(options), local);
  env.OMO_HERDR_TASK_STATE_DIR = 'general';
  assert.equal(resolveTaskStateDir(options), 'general');
  env.OMO_HERDR_DAG_TASK_STATE_DIR = 'dag';
  assert.equal(resolveTaskStateDir(options), 'dag');
  assert.equal(resolveTaskStateDir({ ...options, taskStateDir: 'chosen' }), 'chosen');
});

test('a compacted window restores only the selected leaf and preserves unknown cost', async t => {
  const { source, manager } = fixture(t);
  manager.getBranch = async () => [{ type: 'compaction' }];
  manager.getFullBranch = async (leaf, { signal }) => [entry(signal.aborted ? 'gone' : leaf)];
  manager.getUsageTotals = () => ({ costUnknown: true, totalTokens: 22 });
  await source.start();
  const { todo, usage } = source.snapshot();
  assert.equal(todo.availability, 'current');
  assert.equal(todo.target.content, 'selected');
  assert.deepEqual(usage, { costUnknown: true, totalTokens: 22 });
});

test('explicit Todo clears survive fallback and unchanged reads emit nothing', async t => {
  const { source, manager } = fixture(t);
  manager.getBranch = async () => [{ ...entry(''), data: { todos: [] } }];
  manager.getFullBranch = async () => [entry('obsolete')];
  const changes = [];
  source.onChange(snapshot => changes.push(snapshot.todo.availability));
  await source.start();
  await source.refresh();
  assert.deepEqual(changes, ['empty']);
});

for (const key of ['getLeafId', 'getSessionId']) {
  test(`late branch cannot publish after ${key} changes`, async t => {
    const { source, manager } = fixture(t);
    const late = Promise.withResolvers();
    manager.getBranch = () => late.promise;
    const starting = source.start();
    manager[key] = () => 'other';
    late.resolve([entry('obsolete')]);
    await starting;
    assert.equal(source.snapshot().todo.availability, 'waiting');
  });
}

test('session disposal while reading retires the event listener', async t => {
  const { source, manager, events } = fixture(t);
  manager.getBranch = async () => { throw Object.assign(new Error('gone'), { name: 'SessionDisposedError' }); };
  await source.start();
  assert.equal(events.listenerCount(channel), 0);
});

test('a slow branch cannot roll back broker status published during the read', { timeout: 3000 }, async t => {
  const { source, host, manager, send } = fixture(t);
  const hold = Promise.withResolvers(), entered = Promise.withResolvers(), update = Promise.withResolvers();
  host[ready] = () => { entered.resolve(); return null; };
  manager.getBranch = () => hold.promise;
  source.onChange(update.resolve);
  const starting = source.start();
  await entered.promise;
  host[api] = { version: 1, getClient() {} };
  send('omo.task.updated', { tasks: [{ task_id: 'st_late' }] });
  await update.promise;
  hold.resolve([entry('selected')]);
  await starting;
  const { collab, todo } = source.snapshot();
  assert.equal(collab.status.state, 'connected');
  assert.equal(todo.target.content, 'selected');
});

test('workers exclude DAG members and retain fallbackEffort despite malformed and cyclic checkpoints', async t => {
  const { source, save } = fixture(t);
  save('tasks/st_solo.json', { task_id: 'st_solo', parent_session_id: 'own', fallbackEffort: 'high',
    status: 'running', description: '\x1b[31mwork\x1b[0m', spawn_spec: { prompt: 'private' } });
  save('tasks/st_build.json', { task_id: 'st_build', parent_session_id: 'own', status: 'running' });
  save('dag/runs/build.json', run);
  save('dag/runs/foreign.json', { ...run, runId: 'foreign', parentSessionId: 'other' });
  save('dag/runs/broken.json', '{');
  save('dag/runs/cycle.json', { ...run, runId: 'loop', edges: [{ from: 'compile', to: 'compile' }] });
  await source.start();
  const { workers, dag } = source.snapshot();
  assert.deepEqual(workers.roots, [{ id: 'st_solo', description: 'work', reasoningEffort: 'high', status: 'running' }]);
  assert.deepEqual(dag.runs.map(item => [item.id, item.layers.length]), [['build', 1], ['loop', 0]]);
  assert.match(dag.runs[1].error, /cycl/i);
});

test('RPC bursts publish only owned runs and workers, preferring explicit effort', { timeout: 3000 }, async t => {
  const { source, send } = fixture(t);
  await source.start();
  const next = Promise.withResolvers();
  source.onChange(next.resolve);
  send('omo.task.updated', { tasks: [{ task_id: 'st_other' }] }, 'foreign');
  send('omo.dag.updated', { runs: [run] });
  send('omo.dag.updated', { runs: [] }, 'foreign');
  send('omo.task.updated', { tasks: [{ task_id: 'st_build' }, { task_id: 'st_local', fallbackEffort: 'low',
    requested_model: { reasoning_effort: 'high' } }] });
  const snapshot = await next.promise;
  assert.deepEqual(snapshot.workers.roots, [{ id: 'st_local', reasoningEffort: 'high' }]);
  assert.equal(snapshot.dag.runs[0].id, 'build');
});

test('a late-created task directory delivers disk changes without a manual refresh', { timeout: 3000 }, async t => {
  const { source, save } = fixture(t);
  await source.start();
  const next = Promise.withResolvers();
  source.onChange(next.resolve);
  save('tasks/st_new.json', { task_id: 'st_new', parent_session_id: 'own', status: 'completed' });
  assert.deepEqual((await next.promise).workers.history.map(task => task.id), ['st_new']);
});

test('in-process broker and lead ledger drive Collab with no status file', async t => {
  const { source, host, save } = fixture(t);
  host[ready] = () => ({ version: 1, getClient() {} });
  const jobFacts = { job_id: 'lead', status: 'active', counters: { consults: 2 },
    stops: { a: { status: 'open' }, b: { status: 'closed' } } };
  host[advisor] = { runtime: { getSessionStatus: () => 'lead', ledger: { jobFacts } } };
  save('.agent-coordination-install/receipt.json', { adapter: { baseline_sha256: 'a'.repeat(64) } });
  await source.start();
  const { collab } = source.snapshot();
  assert.deepEqual(collab.status, { state: 'connected', protocol: 'api v1', baseline: 'a'.repeat(64) });
  assert.equal(collab.advisorScope, 'session');
  assert.deepEqual(collab.advisor, { state: 'on', job: 'lead', consults: 2, stops: 1, last: null });
});

test('disabled broker, global advisor and session-only activity are distinguished', async t => {
  const { source, host, save } = fixture(t, { env: { OMO_AGENT_COORDINATION: '0' } });
  host[api] = { version: 1, getClient() {} };
  const ts = '2026-12-01T00:00:00Z';
  save('coordination-activity.jsonl', ['own', 'foreign'].map(session => JSON.stringify({
    v: 1, ts, kind: 'ask', from: 'lead', summary: session, session, ok: null,
  }) + '\n').join(''));
  save('logs/oracle-advisor.jsonl', JSON.stringify({ at: ts, event: 'consult', job_id: 'global' }) + '\n');
  await source.start();
  const { collab } = source.snapshot();
  assert.equal(collab.status.state, 'disabled');
  assert.equal(collab.advisorScope, 'global');
  assert.deepEqual(collab.events.map(event => event.summary), ['own']);
});

test('worker, non-UI, non-TUI and child contexts perform no branch reads', async () => {
  let reads = 0;
  for (const option of [{ sessionKind: 'worker' }, { hasUI: false }, { mode: 'rpc' },
    { file: 'C:\\root\\senpi-task\\children\\x\\session.jsonl' }, { file: '/senpi-task/children/x' }]) {
    const sessionManager = { getSessionFile: () => option.file, getSessionId: () => 'own', getLeafId: () => 'leaf',
      getBranch: async () => { reads++; return []; } };
    const source = createDataSource({ ctx: { hasUI: true, mode: 'tui', sessionManager, ...option }, pi: option });
    try { await source.start(); await source.refresh(); }
    finally { source.dispose(); }
  }
  assert.equal(reads, 0);
});

test('repeated shutdown aborts branch reads and retires advisor and RPC subscriptions', async t => {
  const { manager, source, events, host } = fixture(t);
  const ledger = new EventEmitter();
  ledger.subscribe = listener => { ledger.on('change', listener); return () => ledger.off('change', listener); };
  host[advisor] = { runtime: { ledger } };
  const signals = [];
  manager.getBranch = async (_, { signal }) => { signals.push(signal); return [entry('late')]; };
  for (let i = 0; i < 10; i++) {
    const pending = source.start();
    ledger.emit('change');
    source.stop();
    await pending;
  }
  assert.equal(signals.filter(signal => signal.aborted).length, 10);
  assert.equal(events.listenerCount(channel), 0);
  assert.equal(ledger.listenerCount('change'), 0);
  assert.equal(source.snapshot().todo.availability, 'waiting');
});
