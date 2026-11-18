import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { TodoPane } from '../packages/todo/src/controller.mjs';
import { FixedDagPane } from '../packages/dag/src/controller.mjs';
import { displayOwnerKey } from '../packages/todo/src/display-bridge.mjs';
import { claimParentSlot, validParentSlot } from '../packages/todo/src/parent-slot.mjs';

const parent = { paneId: 'w1:p10', tabId: 'w1:t1', shell: { pid: 28288, birth: 'old-shell' } };
const producer = { pid: 96472, birth: 'old-producer', executable: 'node.exe', argvDigest: 'a'.repeat(64) };
const newParent = { ...parent, shell: { pid: 68760, birth: 'new-shell' } };
const newProducer = { ...producer, pid: process.pid, birth: 'new-producer' };

async function fixture(t, cleanup = true) {
  const root = await mkdtemp(join(tmpdir(), 'slot-reincarnation-'));
  if (cleanup) t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = join(root, 'dashboard.sock');
  await writeFile(socketPath, '');
  const binding = { stateDir: root, socketPath, parent, producer, sessionId: 'old-session',
    observe: async ({ target }) => ({ parent, producer, target }) };
  const old = await claimParentSlot(binding);
  await old.join('todo', 'old-todo');
  await old.join('dag', 'old-dag');
  const original = {};
  for (const [i, role] of ['todo', 'workers', 'dag'].entries()) {
    const participant = role === 'todo' ? 'todo' : 'dag';
    const target = { paneId: `w1:p${11 + i}`, tabId: parent.tabId,
      shell: { pid: 300 + i, birth: `shell-${i}` },
      viewer: { ...producer, pid: 400 + i, birth: `viewer-${i}` },
      statePath: join(root, `${role}-state.json`), sourcePath: join(root, `${role}-source.json`),
      cachePath: join(root, `${role}-${role === "todo" ? "cache" : "state"}.json`), prefsPath: join(root, `${role}-prefs.json`),
      launchToken: `${role}-launch`, controlToken: `${role}-control` };
    original[role] = target;
    const capability = old.capability(participant, role);
    await old.registerRole(capability, target);
    await old.perform(old.capability(participant, role), { type: 'run', target }, async () => ({ effects: Promise.resolve() }));
  }
  for (const [role, target] of Object.entries(original)) {
    await old.ackRole({ ...old.capability(role === 'todo' ? 'todo' : 'dag', role), ...target,
      sequence: 1, painted: true });
  }
  await old.ready();
  const previous = old.snapshot;
  await old.drain('todo', 'old-todo');
  await old.drain('dag', 'old-dag');
  await old.release();
  // Model loss of the producer without a shutdown journal: no owner remains,
  // but the last actual READY publication and its settled operations survive.
  const { slotPath, leasePath } = old.paths;
  const seed = async value => {
    assert.equal(validParentSlot(value), true);
    await writeFile(slotPath, JSON.stringify(value));
  };
  await seed(previous);
  const options = { ...binding, parent: newParent, producer: newProducer, sessionId: 'new-session',
    observe: async () => ({ parent: newParent, producer: newProducer }),
    observePrevious: async identity => ({ identity, state: 'dead' }),
    observePreviousShell: async identity => ({ identity, state: 'dead' }) };
  return { root, previous, options, slotPath, leasePath, seed };
}

test('restored public IDs with a new parent shell can claim a settled READY predecessor', async t => {
  const f = await fixture(t);
  const actor = await claimParentSlot(f.options);
  try {
    const now = JSON.parse(await readFile(f.slotPath, 'utf8'));
    assert.equal(now.layoutKey, f.previous.layoutKey);
    assert.equal(now.generation, f.previous.generation + 1);
    assert.deepEqual(now.parent, newParent);
    assert.deepEqual(now.producer, newProducer);
    assert.equal(now.phase, 'CLAIMED');
    assert.notEqual(now.ownerNonce, f.previous.ownerNonce);
    assert.deepEqual(now.operations, f.previous.operations);
    for (const [role, entry] of Object.entries(now.roles)) {
      assert.deepEqual(entry, { ...f.previous.roles[role], ack: null });
    }
  } finally { await actor.release(); }
});

for (const [scenario, code] of [
  ['live producer', 'LIVE_INCUMBENT'], ['unknown producer', 'LIVE_INCUMBENT'],
  ['held SQLite lease', 'SQLITE_BUSY'], ['unproven old shell', 'PARENT_MISMATCH'],
  ['foreign tab', 'PARENT_MISMATCH'], ['mismatched native observation', 'IDENTITY_MISMATCH'],
  ['ambiguous effect', 'EFFECT_UNKNOWN'], ['released but live producer', 'LIVE_INCUMBENT'],
]) test(`restored public IDs reject ${scenario} without rewriting the journal`, async t => {
  const f = await fixture(t), options = { ...f.options };
  let lease;
  if (scenario === 'live producer' || scenario === 'released but live producer')
    options.observePrevious = async identity => ({ identity, state: 'live' });
  if (scenario === 'released but live producer') await f.seed({ ...f.previous, phase: 'RELEASED',
    transaction: { ...f.previous.transaction, phase: 'RELEASED' }, participants: {},
    roles: {}, operations: [] });
  if (scenario === 'unknown producer') options.observePrevious = async () => null;
  if (scenario === 'held SQLite lease') {
    lease = new DatabaseSync(f.leasePath);
    lease.exec('BEGIN IMMEDIATE');
  }
  if (scenario === 'unproven old shell') options.observePreviousShell = async () => null;
  if (scenario === 'foreign tab') options.parent = { ...newParent, tabId: 'foreign' };
  if (scenario === 'mismatched native observation') options.observe = async () => ({ parent, producer: newProducer });
  if (scenario === 'ambiguous effect') await f.seed({ ...f.previous,
    operations: f.previous.operations.map((op, i) => i === 0 ? { ...op, status: 'UNKNOWN' } : op) });
  const before = await readFile(f.slotPath);
  try {
    await assert.rejects(claimParentSlot(options), { code });
    assert.deepEqual(await readFile(f.slotPath), before);
  } finally { lease?.close(); }
});

async function restoredCore(t) {
  const f = await fixture(t, false), actor = await claimParentSlot(f.options);
  t.after(async () => { try { for (const [name, participant] of Object.entries(actor.snapshot.participants)) await actor.drain(name, participant.lifetimeId); await actor.release(); } finally { await rm(f.root, { recursive: true, force: true }); } });
  const date = '2026-11-18T14:00:00Z', powershell = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  const panes = [{ pane_id: parent.paneId, tab_id: parent.tabId }], shells = new Map(), inventory = new Map(), calls = [];
  const herdr = async (verb, ...args) => {
    calls.push([verb, ...args]);
    if (verb === 'list') return { panes };
    if (verb === 'layout') return { layout: { tab_id: parent.tabId, panes } };
    if (verb === 'get') return { pane: panes.find(pane => pane.pane_id === args[0]) };
    if (verb === 'process-info') {
      const row = shells.get(args[1]);
      return { process_info: { pane_id: args[1], shell_pid: row.ProcessId,
        foreground_processes: [{ pid: row.ProcessId, argv: [powershell] }] } };
    }
    throw Error(`unexpected Herdr mutation ${verb}`);
  };
  const inspectShell = async pid => inventory.get(pid) ?? [];
  const { stateDir, socketPath, sessionId } = f.options;
  const viewer = join(f.root, 'viewer.mjs');
  const todo = new TodoPane({ managed: true, ctx: { sessionManager: { getSessionId: () => sessionId,
    getSessionFile: () => join(f.root, 'new-session.jsonl') } }, stateDir, cwd: f.root, viewer, herdr, inspectShell,
    environment: { HERDR_PANE_ID: parent.paneId, HERDR_SOCKET_PATH: socketPath } });
  const dag = new FixedDagPane({ managedAvailable: true, stateDir, cwd: f.root, viewer, herdr, inspectShell,
    socket: socketPath, parentPane: parent.paneId, sessionId, node: process.execPath });
  const oldBinding = { parentPaneId: parent.paneId, socketPath, sessionId: f.previous.sessionId,
    ownerKey: displayOwnerKey(socketPath, parent.paneId, f.previous.sessionId) };
  todo.actor = actor; todo.claimRetired = true; todo.scopeEpoch = 2;
  await actor.join('todo', todo.lifetimeId);
  todo.publisherScope = { ...actor.snapshot, lifetimeId: todo.lifetimeId };
  dag.coordinator = { actor, retireRetainedRole: (...args) => todo.retireRetainedRole(...args) };
  await mkdir(todo.directory, { recursive: true });
  const source = new Map();
  for (const [i, [role, reg]] of Object.entries(f.previous.roles).entries()) {
    panes.push({ pane_id: reg.paneId, tab_id: reg.tabId, rect: { x: i * 30, y: 20, width: 30, height: 20 } });
    const shell = { ProcessId: 600 + i, Birth: `new-role-${i}`, CreationDate: date,
      ExecutablePath: powershell, CommandLine: powershell };
    shells.set(reg.paneId, shell); inventory.set(shell.ProcessId, [shell]);
    const record = { ...oldBinding, schema: 'omo-herdr-dashboard/pane/1', role, paneId: reg.paneId,
      tabId: reg.tabId, viewerPath: viewer, nodePath: reg.viewer.executable, statePath: reg.statePath,
      scopeEpoch: 1, launchToken: reg.launchToken, creationProcessId: reg.shell.pid, creationBirth: reg.shell.birth,
      creationDate: '2026-11-17T14:00:00Z', processId: reg.viewer.pid, viewerBirth: reg.viewer.birth, ready: true };
    const path = join(f.root, `${role}.pane.json`);
    await writeFile(path, JSON.stringify(record));
    await writeFile(reg.statePath, JSON.stringify({ ...record, schema: 'omo-herdr-dashboard/role/1',
      managedScope: { generation: reg.generation, sessionId: reg.sessionId, participant: reg.participant,
        lifetimeId: reg.lifetimeId }, prefsPath: reg.prefsPath, cachePath: reg.cachePath }));
    source.set(role, { path, record, shell });
  }
  todo.storage = { path: join(f.root, "new-cache.json") };
  todo.presence = { offer: () => null };
  todo.node = 'node.exe'; // Match the fixture's registered viewer executable.
  return { ...f, actor, todo, dag, source, shells, inventory, calls, panes };
}

const windows = process.platform === 'win32';

test('restored core controllers prepare launches in all three original idle shells', { skip: !windows }, async t => {
  const f = await restoredCore(t), launched = [];
  const before = structuredClone(f.panes);
  f.todo.launchTodo = async record => launched.push(record);
  f.dag.launchRole = f.todo.launchTodo;
  const entries = await f.todo.reconcileLegacy(f.root);
  assert.equal(entries.length, 3);
  await f.todo.replaceRetainedTodo(entries.find(e => e.record.role === 'todo'));
  await f.dag.replaceRetained(entries.filter(e => e.record.role !== 'todo'));
  assert.equal(launched.length, 3);
  for (const record of launched) {
    const expected = f.source.get(record.role);
    assert.equal(record.paneId, expected.record.paneId);
    assert.equal(record.creationProcessId, expected.shell.ProcessId);
    assert.equal(record.creationBirth, expected.shell.Birth);
    assert.equal(record.prepared, true);
    assert.equal(record.processId, undefined);
    assert.notEqual(record.launchToken, expected.record.launchToken);
  }
  assert.deepEqual(f.panes, before);
  assert.ok(f.calls.every(([verb]) => ['list', 'get', 'layout', 'process-info'].includes(verb)));
});

for (const mode of ['occupied restored shell', 'old viewer alive', 'shell changed before preparation']) {
  test(`restored core rejects ${mode} without preparing any command`, { skip: !windows }, async t => {
    const f = await restoredCore(t), { record, shell } = f.source.get('todo');
    const occupy = () => f.inventory.set(shell.ProcessId, [shell, { ...shell,
      ProcessId: 800, ParentProcessId: shell.ProcessId }]);
    if (mode === 'occupied restored shell') occupy();
    if (mode === 'old viewer alive') f.inventory.set(record.processId,
      [{ ProcessId: record.processId, Birth: record.viewerBirth }]);
    if (mode === 'shell changed before preparation') {
      const entry = (await f.todo.reconcileLegacy(f.root)).find(e => e.record.role === 'todo');
      occupy();
      await assert.rejects(f.todo.replaceRetainedTodo(entry), /retained role native identity changed/);
    } else await assert.rejects(f.todo.reconcileLegacy(f.root), /legacy shell or viewer identity unverified/);
    await assert.rejects(readFile(f.todo.recordFile), { code: 'ENOENT' });
    assert.ok(f.calls.every(([verb]) => ['list', 'get', 'layout', 'process-info'].includes(verb)));
  });
}
