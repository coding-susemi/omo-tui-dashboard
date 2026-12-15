import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createModHost } from '../src/mod-contract.mjs';
import { createModRegistry } from '../src/registry.mjs';

async function clockFixture(t) {
  const agentDir = await mkdtemp(join(tmpdir(), 'tui-mod-refresh-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, 'tui-mods');
  await mkdir(dir);
  const helper = join(dir, 'history.js');
  await writeFile(helper, 'export const history = [], gate = {};');
  const { history, gate } = await import(pathToFileURL(helper));
  const path = join(dir, 'clock.mjs');
  async function save(version, id = 'clock') {
    await writeFile(path, `
      import { history, gate } from './history.js';
      const version = '${version}';
      if (gate.started) {
        gate.started.resolve();
        await gate.resume.promise;
      }
      let live = true;
      history.push('load ' + version);
      export default { id: '${id}', apiVersion: 1, slots: { widget: { render: () => live ? version : 'dead' } },
        dispose() { live = false; history.push('dispose ' + version); } };
    `);
    await utimes(path, 1700000000, 1700000000);
  }
  function session() {
    const registry = createModRegistry();
    const host = createModHost({ registry });
    t.after(() => host.dispose());
    const load = signal => host.loadTrustedMods({ agentDir, trustedMods: ['clock', 'sibling'], signal });
    const widget = () => registry.resolve({ config: { enabledMods: ['clock'] } }).slots.widget[0].value.render;
    return { host, load, widget };
  }
  await save('v1');
  return { dir, history, gate, save, session };
}

for (const phase of ['initial', 'replacement']) {
  test(`unchanged invalid ${phase} object is evaluated and disposed once until corrected`, async t => {
    const { dir, history, save, session } = await clockFixture(t);
    const { host, load, widget } = session();
    if (phase === 'replacement') await load();
    await writeFile(join(dir, 'sibling.mjs'), `export default { id: 'sibling', apiVersion: 1 };`);
    await save('invalid', 'wrong');
    for (let i = 0; i < 10; i++) {
      const result = await load();
      assert.deepEqual(result.loaded, i === 0 ? ['sibling'] : []);
      assert.deepEqual(result.skipped, i === 0 ? ['clock.mjs'] : ['clock.mjs', 'sibling.mjs']);
      if (phase === 'replacement') assert.equal(widget()(), 'v1');
    }
    assert.deepEqual(history.filter(event => event.endsWith('invalid')), ['load invalid', 'dispose invalid']);
    await save('v2');
    assert.deepEqual((await load()).loaded, ['clock']);
    assert.equal(widget()(), 'v2');
    assert.deepEqual(host.emitReady().mods.map(mod => mod.id), ['clock', 'sibling']);
  });
}

test('trusted rediscovery replaces a changed widget once and preserves unchanged registrations', async t => {
  const { history, save, session } = await clockFixture(t);
  const { host, load, widget } = session();
  await load();
  const old = widget();
  assert.equal(old(), 'v1');

  await save('v2');
  await load();
  const current = widget();
  assert.equal(current(), 'v2');
  assert.equal(old(), undefined);
  assert.deepEqual((await load()).loaded, []);
  assert.equal(widget(), current);
  host.dispose();
  assert.deepEqual(history, ['load v1', 'load v2', 'dispose v1', 'dispose v2']);
});

test('restoring the original file creates a live widget instead of reviving disposed v1', async t => {
  const { history, save, session } = await clockFixture(t);
  const { host, load, widget } = session();
  await load();
  await save('v2');
  await load();
  assert.equal(widget()(), 'v2');
  await save('v1');
  await load();
  const restored = widget();
  assert.equal(restored(), 'v1');
  await load();
  assert.equal(widget(), restored);
  host.dispose();
  assert.deepEqual(history, ['load v1', 'load v2', 'dispose v1', 'load v1', 'dispose v2', 'dispose v1']);
});

test('retry after abort during module evaluation gets a fresh v2 object', { timeout: 3000 }, async t => {
  const { history, gate, save, session } = await clockFixture(t);
  const { host, load, widget } = session();
  await load();
  await save('v2');
  gate.started = Promise.withResolvers();
  gate.resume = Promise.withResolvers();
  const controller = new AbortController();
  const pending = load(controller.signal);
  await gate.started.promise;
  controller.abort();
  gate.resume.resolve();
  assert.deepEqual((await pending).loaded, []);
  assert.equal(widget()(), 'v1');
  await load();
  assert.equal(widget()(), 'v2');
  host.dispose();
  assert.deepEqual(history, ['load v1', 'load v2', 'dispose v2', 'load v2', 'dispose v1', 'dispose v2']);
});

test('a new session at the same agent path does not reuse the previous session’s disposed widget', async t => {
  const { history, session } = await clockFixture(t);
  const first = session();
  await first.load();
  first.host.dispose();
  const second = session();
  await second.load();
  assert.equal(second.widget()(), 'v1');
  second.host.dispose();
  assert.deepEqual(history, ['load v1', 'dispose v1', 'load v1', 'dispose v1']);
});
