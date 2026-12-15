import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { compileActivation } from '../src/mod-activation.mjs';
import { createModHost } from '../src/mod-contract.mjs';
import { createModRegistry } from '../src/registry.mjs';

for (const outcome of ['success', 'syntax error']) {
  test(`parser deadline is destroyed after ${outcome}`, async () => {
    const pending = new Set();
    const hook = createHook({
      init(id, type) { if (type === 'Timeout') pending.add(id); },
      destroy(id) { pending.delete(id); },
    }).enable();
    try {
      const source = outcome === 'success' ? 'export default { id: "clock" }' : 'export default {';
      const compile = compileActivation({ href: `${import.meta.url}#clock`, source });
      if (outcome === 'success') {
        const activate = await compile;
        assert.equal((await activate()).descriptor.id, 'clock');
      } else await assert.rejects(compile, SyntaxError);
      await setImmediate();
      assert.equal(pending.size, 0);
    } finally {
      hook.disable();
    }
  });
}

for (const [label, declaration] of [
  ['ASI before a from-prefixed call', `export { clock as default } // no semicolon
    fromConfig()
    function fromConfig() { text = 'configured' }`],
  ['escaped quoted alias', String.raw`export { clock /* local */ as 'de\u0066ault' }
    text = 'configured'`],
  ['extra quoted name', `export default clock; export { text as "display-name" }
    text = 'configured'`],
]) {
  test(`disposable widget survives reactivation with ${label}`, async t => {
    const agentDir = await mkdtemp(join(tmpdir(), 'tui-mod-export-'));
    t.after(() => rm(agentDir, { recursive: true, force: true }));
    const dir = join(agentDir, 'tui-mods');
    await mkdir(dir);
    await writeFile(join(dir, 'clock.mjs'), `
      let text;
      const clock = { id: 'clock', apiVersion: 1, slots: { widget: () => text },
        dispose() { text = 'disposed'; } };
      ${declaration}
    `);
    for (let i = 0; i < 2; i++) {
      const registry = createModRegistry();
      const host = createModHost({ registry });
      try {
        const result = await host.loadTrustedMods({ agentDir, trustedMods: ['clock'] });
        assert.deepEqual(result.warnings, []);
        assert.equal(registry.listMods()[0].slots.widget(), 'configured');
      } finally {
        host.dispose();
      }
    }
  });
}

test('a real named re-export cannot reclaim a disposed dependency singleton', async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'tui-mod-export-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, 'tui-mods');
  await mkdir(dir);
  const helper = join(dir, 'shared.js');
  await writeFile(helper, `export const state = { disposed: 0 };
    export const clock = { id: 'clock', apiVersion: 1, dispose() { state.disposed++; } };`);
  await writeFile(join(dir, 'clock.mjs'), `const clock = null;
    export {clock as default} /* actual */ from /* path */
      './shared.js'`);
  const options = { agentDir, trustedMods: ['clock'] };
  const first = createModHost(), second = createModHost();
  try {
    assert.deepEqual((await first.loadTrustedMods(options)).loaded, ['clock']);
    first.dispose();
    const retry = await second.loadTrustedMods(options);
    assert.deepEqual(retry.quarantined, ['clock']);
    assert.match(retry.warnings[0], /re-exported a previously owned descriptor/);
  } finally {
    first.dispose();
    second.dispose();
  }
  assert.equal((await import(pathToFileURL(helper))).state.disposed, 1);
});

test('unchanged rejected alias across hosts is disposed once per attempted activation, never published', async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'tui-mod-reject-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, 'tui-mods');
  await mkdir(dir);
  const helper = join(dir, 'records.js');
  await writeFile(helper, 'export const records = [];');
  const { records } = await import(pathToFileURL(helper));
  await writeFile(join(dir, 'clock.mjs'), `
    // export default 123;
    import { records } from './records.js';
    const record = { url: import.meta.url, disposed: 0 };
    records.push(record);
    const clock = { id: 'bad\\x1b[31m\\nname', apiVersion: 1, dispose: () => record.disposed++ };
    export { clock as mod };
  `);
  for (let i = 0; i < 4; i++) {
    const host = createModHost();
    try {
      const load = () => host.loadTrustedMods({ agentDir, trustedMods: ['clock'] });
      const first = await load();
      assert.deepEqual(first.skipped, ['clock.mjs']);
      assert.match(first.warnings[0], /mod id must match/);
      assert.doesNotMatch(first.warnings[0], /[\x1b\n]/);
      assert.deepEqual((await load()).warnings, []);
      assert.deepEqual(host.emitReady().mods, []);
    } finally {
      host.dispose();
    }
  }
  assert.deepEqual(records.map(r => r.disposed), [1, 1, 1, 1]);
  assert.ok(new Set(records.map(r => r.url)).size <= 2);
});

test('interrupted reactivations keep native imports, fresh named descriptors and bounded identities', { timeout: 5000 }, async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'tui-mod-interrupt-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, 'tui-mods');
  await mkdir(dir);
  const helper = join(dir, 'state.js');
  await writeFile(helper, 'export const state = { activations: [] }; export let count = 0; export function tick() { count++; }');
  const { state, tick } = await import(pathToFileURL(helper));
  await writeFile(join(dir, 'clock.mjs'), `
    import /* declaration */ { state, count as live } from './state.js'
    const message = \`export default 3; import x from "missing";\`;
    // export const mod = {};
    const record = { url: import.meta.url, disposed: 0 };
    state.activations.push(record);
    state.started.resolve();
    await state.resume.promise;
    const helper = await import('./state.js');
    export const mod = { id: 'clock', apiVersion: 1, slots: { widget: {
      render: () => [message, live, helper.state === state, record.disposed]
    } }, dispose() { record.disposed++; } };
  `);
  const registry = createModRegistry();
  const host = createModHost({ registry });
  t.after(() => host.dispose());
  for (let i = 0; i < 5; i++) {
    state.started = Promise.withResolvers();
    state.resume = Promise.withResolvers();
    const controller = new AbortController();
    const pending = host.loadTrustedMods({ agentDir, trustedMods: ['clock'], signal: controller.signal });
    await Promise.race([state.started.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
    if (i < 4) controller.abort();
    state.resume.resolve();
    assert.deepEqual((await pending).loaded, i < 4 ? [] : ['clock']);
  }
  tick();
  assert.deepEqual(registry.listMods()[0].slots.widget.render(), ['export default 3; import x from "missing";', 1, true, 0]);
  host.dispose();
  assert.deepEqual(state.activations.map(r => r.disposed), [1, 1, 1, 1, 1]);
  assert.ok(new Set(state.activations.map(r => r.url)).size <= 2);
});
