import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MOD_API_VERSION, MOD_EVENT_CHANNELS, createModHost } from '../src/mod-contract.mjs';
import { createModRegistry } from '../src/registry.mjs';

const mod = (id, slots = {}, extra = {}) => ({ id, apiVersion: MOD_API_VERSION, slots, ...extra });

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'tui-modes-ownership-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('stale pending hook, retained hook, async disposer, and shared-registry reload never remove or quarantine replacement', async () => {
  for (const mode of ['pending', 'retained', 'disposer', 'reload']) {
    const registry = createModRegistry();
    const old = createModHost({ registry });
    const gate = Promise.withResolvers();
    gate.promise.catch(() => {});
    const id = 'same';
    let gone = 0;
    let fresh = 0;
    let oldHookCalls = 0;
    const render = () => registry.resolve({ config: { enabledMods: [id] } }).slots.widget[0]?.value.render;

    assert.equal(old.registerMod(mod(id, {
      widget: { render: () => { oldHookCalls += 1; return gate.promise; } },
    }, {
      dispose() { gone += 1; if (mode === 'disposer') return gate.promise; },
    })).ok, true);

    const retained = render();
    let work = mode === 'pending' || mode === 'reload' ? retained() : undefined;
    assert.equal(old.unregisterMod(id), true);
    if (mode === 'reload') old.dispose();

    const now = old.disposed ? createModHost({ registry }) : old;
    assert.equal(now.registerMod(mod(id, {
      widget: { render: () => 42 },
    }, { dispose() { fresh += 1; } })).ok, true);
    assert.equal(render()(), 42);

    if (mode === 'retained') {
      assert.equal(retained(), undefined);
      assert.equal(oldHookCalls, 0);
    }
    gate.reject(new Error('stale'));
    await work;
    await Promise.resolve();

    assert.equal(render()?.(), 42, mode);
    assert.equal(gone, 1, mode);
    assert.equal(fresh, 0, mode);
    assert.equal(old.isQuarantined(id), false, mode);
    assert.equal(now.isQuarantined(id), false, mode);

    now.dispose();
    now.dispose();
    assert.deepEqual([gone, fresh], [1, 1], mode);
  }
});

test('late import and factory rejections after host dispose or concurrent bus registration are fenced', async () => {
  await withTempDir(async dir => {
    const agentDir = join(dir, 'agent');
    const modsDir = join(agentDir, 'tui-mods');
    await mkdir(modsDir, { recursive: true });
    await writeFile(join(modsDir, 'same.mjs'), 'export default { id: "same", apiVersion: 1, slots: {} };');

    for (const stage of ['import', 'factory']) {
      const registry = createModRegistry();
      const started = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const old = createModHost({
        registry,
        loadModule: async () => {
          if (stage === 'import') { started.resolve(); return gate.promise; }
          return { default: () => { started.resolve(); return gate.promise; } };
        },
      });
      const loading = old.loadTrustedMods({ agentDir, trustedMods: ['same'] });
      await started.promise;
      old.dispose();

      let freshDisposes = 0;
      const now = createModHost({ registry });
      assert.equal(now.registerMod(mod('same', { widget: { render: () => 99 } }, { dispose() { freshDisposes += 1; } })).ok, true);

      gate.reject(new Error(`late ${stage} boom`));
      const result = await loading;
      assert.deepEqual(result.loaded, []);
      assert.deepEqual(result.quarantined, []);
      assert.equal(old.isQuarantined('same'), false);
      assert.equal(now.isQuarantined('same'), false);
      assert.equal(registry.resolve({ config: { enabledMods: ['same'] } }).slots.widget[0].value.render(), 99);
      assert.equal(freshDisposes, 0);
      now.dispose();
      assert.equal(freshDisposes, 1);
    }

    // Concurrent bus registration while import is in flight on the same host
    const registry = createModRegistry();
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const host = createModHost({ registry, loadModule: () => { started.resolve(); return gate.promise; } });
    const loading = host.loadTrustedMods({ agentDir, trustedMods: ['same'] });
    await started.promise;
    assert.equal(host.registerMod(mod('same', { status: { text: 'bus-live' } })).ok, true);
    gate.reject(new Error('stale file import'));
    await loading;
    assert.equal(host.isQuarantined('same'), false);
    assert.equal(registry.resolve({ config: { enabledMods: ['same'] } }).slots.status[0].value.text, 'bus-live');
    host.dispose();
  });
});

test('shared registry hosts never unregister or quarantine another host entry', () => {
  const registry = createModRegistry();
  const hostA = createModHost({ registry });
  const hostB = createModHost({ registry });
  let disposeA = 0;
  let disposeB = 0;

  assert.equal(hostA.registerMod(mod('alpha', { status: { text: 'a' } }, { dispose() { disposeA += 1; } })).ok, true);
  assert.equal(hostB.registerMod(mod('beta', { status: { text: 'b' } }, { dispose() { disposeB += 1; } })).ok, true);

  assert.equal(hostA.unregisterMod('beta'), false);
  assert.equal(hostA.quarantineMod('beta', new Error('foreign')), true);
  assert.deepEqual(registry.listMods().map(m => m.id), ['alpha', 'beta']);
  assert.equal(disposeB, 0);

  hostA.dispose();
  assert.equal(hostA.quarantineMod('beta', new Error('after-dispose')), false);
  assert.deepEqual(registry.listMods().map(m => m.id), ['beta']);
  assert.equal(disposeA, 1);
  assert.equal(disposeB, 0);

  hostB.dispose();
  assert.deepEqual(registry.listMods(), []);
  assert.equal(disposeB, 1);
});

test('throwing warning sink and failing listener detachment are surfaced and activeListeners stays accurate', () => {
  const registry = createModRegistry();
  let failOnce = true;
  const detached = [];
  const flakyBus = {
    on(channel) {
      return () => {
        if (channel === MOD_EVENT_CHANNELS.query && failOnce) {
          failOnce = false;
          throw new Error('off exploded');
        }
        detached.push(channel);
      };
    },
    emit() {},
  };

  let modDisposes = 0;
  const host = createModHost({
    registry,
    events: flakyBus,
    warnings: () => { throw new Error('sink down'); },
  });
  assert.equal(host.activeListeners, 3);
  assert.equal(host.registerMod(mod('healthy', { status: { text: 'ok' } }, { dispose() { modDisposes += 1; } })).ok, true);

  host.dispose();
  assert.equal(host.activeListeners, 1);
  assert.equal(modDisposes, 1);
  assert.deepEqual(detached, [MOD_EVENT_CHANNELS.register, MOD_EVENT_CHANNELS.unregister]);
  assert.ok(host.getWarnings().some(w => w.includes('failed to detach listener for "tui-modes:query": off exploded')));
  assert.ok(host.getWarnings().some(w => w.includes('warning sink failed: sink down')));

  // Second dispose retries only the still-attached listener without re-disposing mods
  host.dispose();
  assert.equal(host.activeListeners, 0);
  assert.equal(modDisposes, 1);
  assert.deepEqual(detached, [MOD_EVENT_CHANNELS.register, MOD_EVENT_CHANNELS.unregister, MOD_EVENT_CHANNELS.query]);

  // Bus without any unsubscribe mechanism keeps activeListeners non-zero and warns
  const noOffHost = createModHost({ events: { on() {}, emit() {} } });
  noOffHost.dispose();
  assert.equal(noOffHost.activeListeners, 3);
  assert.equal(noOffHost.getWarnings().filter(w => w.includes('no unsubscribe method')).length, 3);
});
