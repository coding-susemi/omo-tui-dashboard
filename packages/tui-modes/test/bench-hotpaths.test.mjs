import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/bench-hotpaths.mjs', import.meta.url));
const scenarios = ['todo-jsonl', 'task-data', 'dag-layering', 'coordination-jsonl', 'render-cache'];
const sequential = ['--scenario', 'all', '--iterations', '3', '--json', '--seed', '20261214'];

const runCli = (args, env = {}, cwd = undefined) => spawnSync(process.execPath, [script, ...args], {
  encoding: 'utf8', env: { ...process.env, ...env }, cwd, timeout: 60_000,
});

function assertScenarioCounts(name, counts) {
  switch (name) {
    case 'todo-jsonl':
      assert.deepEqual(counts, { entries: 2000, phases: 6, tasks: 150, projections: 1 });
      break;
    case 'task-data':
      assert.equal(counts.files, 220);
      assert.equal(counts.roots, 220);
      assert.equal(counts.active + counts.history, 220);
      assert.equal(counts.fallbackEfforts, 220);
      assert.equal(counts.refreshes, 1);
      break;
    case 'dag-layering':
      assert.equal(counts.runs, 8);
      assert.equal(counts.nodes, 2360);
      assert.equal(counts.cycles, 2);
      assert.equal(counts.layers, 193);
      assert.equal(counts.passes, 1);
      break;
    case 'coordination-jsonl':
      assert.equal(counts.lines, 8000);
      assert.equal(counts.events, 200);
      assert.equal(counts.reads, 1);
      break;
    case 'render-cache':
      assert.deepEqual(counts, { frames: 500, minColumns: 60, maxColumns: 180, widths: 121, rows: 1166 });
      break;
    default:
      assert.fail(`unexpected scenario ${name}`);
  }
}

test('all scenarios reproduce identical deterministic JSON with no timing or memory on stdout', () => {
  const first = runCli(sequential);
  const second = runCli(sequential);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stderr, '');
  assert.equal(first.stdout, second.stdout);
  const result = JSON.parse(first.stdout);
  assert.deepEqual(Object.keys(result), ['scenario', 'seed', 'iterations', 'counts', 'checksum']);
  assert.equal(result.scenario, 'all');
  assert.equal(result.seed, 20261214);
  assert.equal(result.iterations, 3);
  assert.deepEqual(Object.keys(result.counts), scenarios);
  assert.match(result.checksum, /^[a-f0-9]{64}$/);
  assert.equal(result.counts['todo-jsonl'].projections, 3);
  assert.equal(result.counts['task-data'].refreshes, 3);
  assert.equal(result.counts['dag-layering'].passes, 3);
  assert.equal(result.counts['coordination-jsonl'].reads, 3);
  assert.equal(result.counts['render-cache'].frames, 1500);
  assert.doesNotMatch(first.stdout, /duration|timing|memory|rss|heap/i);
});

test('each scenario emits its fixture contract and changes checksum with the seed', () => {
  for (const name of scenarios) {
    const first = runCli(['--scenario', name, '--iterations', '1', '--json', '--seed', '7']);
    const second = runCli(['--scenario', name, '--iterations', '1', '--json', '--seed', '8']);
    assert.equal(first.status, 0, `${name}: ${first.stderr}`);
    assert.equal(second.status, 0, `${name}: ${second.stderr}`);
    assert.equal(first.stderr, '', name);
    const left = JSON.parse(first.stdout);
    const right = JSON.parse(second.stdout);
    assert.equal(left.scenario, name);
    assert.equal(left.seed, 7);
    assert.equal(left.iterations, 1);
    assert.match(left.checksum, /^[a-f0-9]{64}$/);
    assert.equal(right.scenario, name);
    assert.notEqual(left.checksum, right.checksum, name);
    assertScenarioCounts(name, left.counts);
  }
});

test('temporary fixture directories are removed after the run', t => {
  const base = mkdtempSync(join(tmpdir(), 'bench-clean-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const scratch = join(base, 'tmp');
  mkdirSync(scratch);
  const result = runCli(['--scenario', 'all', '--iterations', '1', '--json', '--seed', '20261214'], {
    TEMP: scratch, TMP: scratch, TMPDIR: scratch,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(scratch), []);
});

test('timing flags keep stdout identical and route metrics to file and stderr', t => {
  const base = mkdtempSync(join(tmpdir(), 'bench-metrics-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const args = ['--scenario', 'all', '--iterations', '1', '--json', '--seed', '20261214'];
  const plain = runCli(args);
  const metricsFile = join(base, 'metrics.json');
  const timed = runCli([...args, '--metrics-file', metricsFile, '--timing']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(timed.status, 0, timed.stderr);
  assert.equal(timed.stdout, plain.stdout);
  assert.match(timed.stderr, /\[timing\] todo-jsonl: [\d.]+ms/);
  assert.doesNotMatch(timed.stdout, /durationMs|rssBytes|heapUsedBytes|\[timing\]/);
  const metrics = JSON.parse(readFileSync(metricsFile, 'utf8'));
  assert.equal(metrics.scenario, 'all');
  assert.equal(metrics.iterations, 1);
  for (const name of scenarios) {
    const entry = metrics.scenarios[name];
    assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0, name);
    assert.ok(Number.isInteger(entry.memory.rssBytes) && entry.memory.rssBytes > 0, name);
    assert.ok(Number.isInteger(entry.memory.heapUsedBytes) && entry.memory.heapUsedBytes > 0, name);
  }
});

test('empty or whitespace-only metrics-file is rejected like a missing value', t => {
  const base = mkdtempSync(join(tmpdir(), 'bench-invalid-metrics-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const value of ['', '   ', '\t\n']) {
    const result = runCli(['--scenario', 'render-cache', '--iterations', '1', '--json', '--metrics-file', value], {}, base);
    assert.equal(result.status, 2, JSON.stringify(value));
    assert.equal(result.stdout, '', JSON.stringify(value));
    assert.match(result.stderr, /bench-hotpaths: --metrics-file requires a value/);
    assert.deepEqual(readdirSync(base), [], JSON.stringify(value));
  }
});

test('help exits zero and lists every scenario', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Usage:/);
  for (const name of scenarios) assert.match(result.stdout, new RegExp(name));
});

test('unknown scenario exits non-zero with an error on stderr and no stdout', () => {
  const result = runCli(['--scenario', 'not-a-scenario', '--json']);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /unknown scenario: not-a-scenario/);
});
