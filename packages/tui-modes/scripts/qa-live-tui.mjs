import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { installFixture } from './live-fixture.mjs';
import { events, runHost } from './live-terminal.mjs';
import { rasterize } from './live-raster.mjs';
import { verifySelection } from './live-selection.mjs';
import { exerciseDashboard, exerciseChild, exerciseFailure, exerciseSplit, recover } from './live-matrix.mjs';

const { values } = parseArgs({ options: {
  evidence: { type: 'string' }, runtime: { type: 'string' }, 'fail-unsubscribe': { type: 'boolean' },
  'split-only': { type: 'boolean' },
} });
assert.ok(values.evidence?.trim(), 'Usage: node qa-live-tui.mjs --evidence <directory> [--runtime <Senpi root>] [--split-only]');
assert.equal(process.platform, 'win32', 'Windows ConPTY and System.Drawing required');
const runtime = resolve(values.runtime ?? join(homedir(), '.omo/agent/runtime/ebee28e2ffac4faa-4d63ae59570c'));
assert.ok(existsSync(join(runtime, 'dist/bundle/cli.js')), `Set --runtime to the Senpi runtime: ${runtime}`);
const evidence = resolve(values.evidence);
mkdirSync(evidence, { recursive: true });
const prior = join(evidence, 'PTY-RESULT.json');
if (existsSync(prior)) {
  const last = JSON.parse(readFileSync(prior));
  const failed = last.frames?.find(item => item.result === 'FAIL');
  if (failed && /^[\w-]+$/.test(failed.name)) {
    const archive = mkdtempSync(join(evidence, 'failed-'));
    for (const file of ['PTY-RESULT.json', 'cleanup-receipt.json', ...['txt', 'ansi', 'png'].map(ext => `${failed.name}.${ext}`)]) {
      if (existsSync(join(evidence, file))) copyFileSync(join(evidence, file), join(archive, file));
    }
  }
}
const save = (name, data) => writeFileSync(join(evidence, name + '.json'), JSON.stringify(data, null, 2) + '\n');
const result = { result: 'FAIL', argv: process.argv, runtime, commands: [], hosts: [], frames: [] };
save('PTY-RESULT', result);
const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'live-tui-'));
console.log(`Fixture ${root}`);

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

try {
  result.selection = await verifySelection(runtime);
  const fixture = installFixture(root, result.commands);
  if (values['fail-unsubscribe']) fixture.env.QA_FAILED_UNSUBSCRIBE = '1';
  const context = { fixture, runtime, evidence, result };
  try {
    if (!values['split-only']) {
      await runHost(context, fixture.main, exerciseDashboard);
      await runHost(context, fixture.child, exerciseChild);
      await runHost(context, fixture.main, exerciseFailure);
      await runHost(context, fixture.main, recover);
    }
    await runHost(context, fixture.split, exerciseSplit, { cols: 160, rows: 44 });
    assert.equal(existsSync(join(root, 'unexpected')), false, 'Untrusted mod executed');
    assert.equal(JSON.parse(readFileSync(join(fixture.agent, 'settings.json'))).theme, 'dark');
  } finally {
    rasterize(context);
  }
  result.result = 'PASS';
} catch (error) {
  if (!(error instanceof Error)) throw error;
  result.error = error.stack;
  console.error(error);
  process.exitCode = 1;
} finally {
  result.events = events(root);
  const pids = [...new Set([...result.hosts, ...result.events].map(item => item.pid).filter(Boolean))];
  const receipt = { root, pids, remainingPids: pids.filter(alive), tempDeleted: false };
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    receipt.tempDeleted = !existsSync(root);
  } finally {
    if (!receipt.tempDeleted || receipt.remainingPids.length) {
      result.result = 'FAIL';
      process.exitCode = 1;
    }
    save('cleanup-receipt', receipt);
    save('PTY-RESULT', result);
    console.log(`${result.result} PTY ${result.frames.length} frames; ${JSON.stringify(receipt)}`);
  }
}
