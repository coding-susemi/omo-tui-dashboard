import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { MOD_API_VERSION, MOD_EVENT_CHANNELS, createModHost, validateModDescriptor } from '../src/mod-contract.mjs';
import { createModRegistry } from '../src/registry.mjs';

const mod = (id, slots = {}, extra = {}) => ({ id, apiVersion: MOD_API_VERSION, slots, ...extra });
const configWith = extra => ({ ...structuredClone(DEFAULT_CONFIG), ...extra });

function createSenpiBus() {
  const listeners = new Map();
  return {
    on(channel, fn) {
      let set = listeners.get(channel);
      if (!set) { set = new Set(); listeners.set(channel, set); }
      set.add(fn);
      return () => { set.delete(fn); };
    },
    emit(channel, payload) { for (const fn of [...(listeners.get(channel) ?? [])]) fn(payload); },
    listenerCount(channel) { return listeners.get(channel)?.size ?? 0; },
  };
}

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'tui-modes-mod-contract-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('validateModDescriptor enforces apiVersion, id grammar, and callable hook contracts', () => {
  const dispose = () => {};
  const render = () => 'ok';
  const valid = validateModDescriptor(mod('alpha-mod', {
    status: { text: 'ok' },
    widget: { render },
    toolRenderer: { read: { renderCall: render, renderResult: render } },
  }, { priority: 5, hooks: { onReady: render }, dispose }));
  assert.equal(valid.ok, true);
  assert.equal(valid.descriptor.id, 'alpha-mod');
  assert.equal(valid.descriptor.dispose, dispose);
  assert.equal(valid.descriptor.hooks.onReady, render);

  const invalidCases = [
    [null, /plain object/],
    [{ id: 'alpha', apiVersion: 2, slots: {} }, /apiVersion must be 1/],
    [mod('BadId'), /mod id must match/],
    [mod('alpha', {}, { dispose: 'nope' }), /dispose must be a function/],
    [mod('alpha', {}, { hooks: 'nope' }), /hooks must be a plain object/],
    [mod('alpha', {}, { hooks: { onReady: 123 } }), /hook "onReady" must be a function/],
    [mod('alpha', { widget: { render: 'nope' } }), /slot "widget\.render" must be a function/],
    [mod('alpha', { toolRenderer: { read: { renderCall: 42 } } }), /slot "toolRenderer\.read\.renderCall" must be a function/],
    [mod('alpha', { unknown: { a: 1 } }), /unknown slot/],
    [{ ...mod('alpha'), status: { text: 'flat' } }, /must be nested under slots/],
  ];
  for (const [candidate, pattern] of invalidCases) {
    const outcome = validateModDescriptor(candidate);
    assert.equal(outcome.ok, false, String(pattern));
    assert.match(outcome.errors.join(' '), pattern);
  }
});

test('pi.events protocol handles register, query, ready, and unregister across Senpi and EventEmitter buses', () => {
  for (const bus of [createSenpiBus(), new EventEmitter()]) {
    const registry = createModRegistry();
    const warnings = [];
    const host = createModHost({ registry, events: bus, warnings });
    assert.equal(host.activeListeners, 3);
    const readyEvents = [], disposedIds = [], registerReplies = [], queryReplies = [], unregReplies = [];
    const offReady = bus.on(MOD_EVENT_CHANNELS.ready, payload => readyEvents.push(payload));

    bus.emit(MOD_EVENT_CHANNELS.register, {
      mod: mod('bus-alpha', { status: { text: 'live' }, widget: { render: label => `w:${label}` } }, { priority: 10, dispose: () => disposedIds.push('bus-alpha') }),
      reply: res => registerReplies.push(res),
    });
    bus.emit(MOD_EVENT_CHANNELS.register, mod('bus-beta', { footer: () => 'foot' }, { dispose: () => disposedIds.push('bus-beta') }));
    assert.deepEqual(registerReplies, [{ ok: true, id: 'bus-alpha' }]);

    bus.emit(MOD_EVENT_CHANNELS.query, { requestId: 'req-1', reply: state => queryReplies.push(state) });
    assert.equal(queryReplies.length, 1);
    assert.equal(queryReplies[0].apiVersion, 1);
    assert.equal(queryReplies[0].requestId, 'req-1');
    assert.deepEqual(queryReplies[0].mods.map(m => m.id), ['bus-beta', 'bus-alpha']);
    assert.equal(readyEvents.length, 1);
    assert.equal(readyEvents[0].requestId, 'req-1');

    host.emitReady();
    assert.equal(readyEvents.length, 2);

    bus.emit(MOD_EVENT_CHANNELS.unregister, { id: 'bus-alpha', reply: res => unregReplies.push(res) });
    assert.deepEqual(unregReplies, [{ ok: true, id: 'bus-alpha' }]);
    assert.deepEqual(disposedIds, ['bus-alpha']);
    assert.deepEqual(registry.listMods().map(m => m.id), ['bus-beta']);

    bus.emit(MOD_EVENT_CHANNELS.unregister, 'bus-beta');
    assert.deepEqual(disposedIds, ['bus-alpha', 'bus-beta']);
    assert.deepEqual(registry.listMods(), []);

    if (typeof offReady === 'function') offReady(); else bus.removeAllListeners(MOD_EVENT_CHANNELS.ready);
    host.dispose();
    host.dispose();
    assert.equal(host.activeListeners, 0);
    for (const ch of [MOD_EVENT_CHANNELS.register, MOD_EVENT_CHANNELS.unregister, MOD_EVENT_CHANNELS.query]) assert.equal(bus.listenerCount(ch), 0, ch);
    assert.deepEqual(warnings, []);
  }
});

test('malformed bus payloads and re-entrant query listeners warn cleanly without breaking healthy mods', () => {
  const bus = createSenpiBus();
  const registry = createModRegistry();
  const warnings = [];
  const host = createModHost({ registry, events: bus, warnings });
  host.registerMod(mod('steady-mod', { status: { text: 'ok' } }));

  bus.emit(MOD_EVENT_CHANNELS.register, null);
  bus.emit(MOD_EVENT_CHANNELS.register, { id: 'bad-ver', apiVersion: 99, slots: {} });
  bus.emit(MOD_EVENT_CHANNELS.register, { mod: mod('reply-throws', { status: { text: 'x' } }), reply: () => { throw new Error('reply crash'); } });
  bus.emit(MOD_EVENT_CHANNELS.unregister, { id: 12345 });

  let readyCount = 0;
  bus.on(MOD_EVENT_CHANNELS.ready, () => {
    readyCount += 1;
    if (readyCount === 1) bus.emit(MOD_EVENT_CHANNELS.query, { requestId: 'nested' });
  });
  bus.emit(MOD_EVENT_CHANNELS.query, { requestId: 'outer' });

  assert.equal(readyCount, 1);
  assert.deepEqual(registry.listMods().map(m => m.id), ['reply-throws', 'steady-mod']);
  assert.equal(warnings.length, 4);
  host.dispose();
});

test('throwing sync and async slot hooks quarantine the failing mod with one warning while siblings run', async () => {
  const registry = createModRegistry();
  const warnings = [];
  const host = createModHost({ registry, warnings });
  let flakyCalls = 0, flakyDisposes = 0, asyncDisposes = 0, healthyDisposes = 0;

  host.registerMod(mod('flaky-sync', { widget: { render: () => { flakyCalls += 1; throw new Error('\x1b[31mbombed\nline\x1b[0m'); } } }, { dispose: () => { flakyDisposes += 1; throw new Error('secondary dispose boom'); } }));
  host.registerMod(mod('flaky-async', { widget: { render: async () => { throw new Error('async boom'); } } }, { dispose: () => { asyncDisposes += 1; } }));
  host.registerMod(mod('healthy-mod', { status: { label: 'healthy' }, widget: { render: name => `hello:${name}` } }, { dispose: () => { healthyDisposes += 1; } }));

  const resolved = registry.resolve({ config: configWith({ enabledMods: ['flaky-sync', 'flaky-async', 'healthy-mod'] }) });
  const entry = id => resolved.slots.widget.find(item => item.modId === id);

  assert.equal(entry('flaky-sync').value.render(), undefined);
  assert.equal(entry('flaky-sync').value.render(), undefined);
  assert.equal(host.quarantineMod('flaky-sync', new Error('duplicate quarantine')), false);
  assert.equal(flakyCalls, 1);
  assert.equal(flakyDisposes, 1);
  assert.equal(host.isQuarantined('flaky-sync'), true);
  assert.equal(warnings.filter(w => w.includes('flaky-sync')).length, 1);
  assert.doesNotMatch(warnings[0], /\x1b|\n/);

  assert.equal(await entry('flaky-async').value.render(), undefined);
  assert.equal(await entry('flaky-async').value.render(), undefined);
  assert.equal(asyncDisposes, 1);
  assert.equal(host.isQuarantined('flaky-async'), true);
  assert.equal(warnings.filter(w => w.includes('flaky-async')).length, 1);

  assert.equal(entry('healthy-mod').value.render('world'), 'hello:world');
  assert.deepEqual(registry.listMods().map(m => m.id), ['healthy-mod']);
  assert.equal(host.registerMod(mod('flaky-sync')).ok, false);
  assert.equal(warnings.filter(w => w.includes('flaky-sync')).length, 1);

  host.dispose();
  host.dispose();
  assert.deepEqual([flakyDisposes, asyncDisposes, healthyDisposes], [1, 1, 1]);
});

test('loadTrustedMods imports only listed agentDir/tui-mods/*.mjs lexically, skips unlisted with spy===0, and quarantines throwing mods', async () => {
  await withTempDir(async dir => {
    const agentDir = join(dir, 'agent');
    const modsDir = join(agentDir, 'tui-mods');
    const projectModsDir = join(dir, 'project', '.omo', 'tui-mods');
    await Promise.all([mkdir(modsDir, { recursive: true }), mkdir(projectModsDir, { recursive: true })]);

    const sentinelPath = join(dir, 'unlisted-sentinel.txt');
    const projectSentinelPath = join(dir, 'project-sentinel.txt');
    await Promise.all([
      writeFile(join(modsDir, 'alpha.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinelPath)}, 'RAN'); export default { id: 'alpha', apiVersion: 1, slots: {} };`),
      writeFile(join(modsDir, 'bravo.mjs'), `throw new Error('bravo top-level crash');`),
      writeFile(join(modsDir, 'charlie.mjs'), `export default ({ id }) => ({ id, apiVersion: 1, priority: 3, slots: { status: { text: 'charlie-ok' }, widget: { render: v => 'charlie:' + v } } });`),
      writeFile(join(modsDir, 'delta.mjs'), `export default { id: 'wrong-id', apiVersion: 1, slots: {} };`),
      writeFile(join(modsDir, 'echo.mjs'), `export default () => { throw new Error('echo factory crash'); };`),
      writeFile(join(modsDir, 'notes.txt'), 'ignored'),
      writeFile(join(projectModsDir, 'charlie.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(projectSentinelPath)}, 'PROJECT'); export default { id: 'charlie', apiVersion: 1, slots: {} };`),
    ]);

    const loadOrder = [];
    const registry = createModRegistry();
    const warnings = [];
    const host = createModHost({
      registry, warnings,
      loadModule: async filePath => { loadOrder.push(basename(filePath)); return import(pathToFileURL(filePath).href); },
    });

    const outcome = await host.loadTrustedMods({ agentDir, config: configWith({ trustedMods: ['bravo', 'charlie', 'delta', 'echo'] }) });
    assert.equal(existsSync(sentinelPath), false);
    assert.equal(existsSync(projectSentinelPath), false);
    assert.equal(loadOrder.filter(name => name === 'alpha.mjs').length, 0);
    assert.deepEqual(loadOrder, ['bravo.mjs', 'charlie.mjs', 'delta.mjs', 'echo.mjs']);
    assert.deepEqual(outcome.loaded, ['charlie']);
    assert.deepEqual(outcome.quarantined, ['bravo', 'echo']);
    assert.deepEqual(outcome.skipped, ['alpha.mjs', 'delta.mjs']);
    for (const token of ['bravo', 'echo', 'alpha.mjs', 'delta.mjs']) assert.equal(warnings.filter(w => w.includes(token)).length, 1, token);

    const resolved = registry.resolve({ config: configWith({ enabledMods: ['charlie'] }) });
    assert.equal(resolved.slots.status[0].value.text, 'charlie-ok');
    assert.equal(resolved.slots.widget[0].value.render('hi'), 'charlie:hi');

    const second = await host.loadTrustedMods({ agentDir, config: configWith({ trustedMods: ['bravo', 'charlie'] }) });
    assert.deepEqual(second.loaded, []);
    assert.equal(warnings.filter(w => w.includes('bravo')).length, 1);
    host.dispose();
  });
});

test('loadTrustedMods handles missing dir, non-dir path, escaping symlinks, and mid-load abort without leaking', async () => {
  await withTempDir(async dir => {
    const missingHost = createModHost();
    assert.deepEqual(await missingHost.loadTrustedMods({ agentDir: join(dir, 'absent'), config: DEFAULT_CONFIG }), { loaded: [], skipped: [], quarantined: [], warnings: [] });
    missingHost.dispose();

    const badAgent = join(dir, 'bad-agent');
    await mkdir(badAgent, { recursive: true });
    await writeFile(join(badAgent, 'tui-mods'), 'not a directory');
    const badHost = createModHost();
    const badDir = await badHost.loadTrustedMods({ agentDir: badAgent, config: DEFAULT_CONFIG });
    assert.equal(badDir.warnings.length, 1);
    assert.match(badDir.warnings[0], /could not read trusted mods directory/);
    badHost.dispose();

    const agentDir = join(dir, 'cancel-agent');
    const modsDir = join(agentDir, 'tui-mods');
    await mkdir(modsDir, { recursive: true });
    const outsideFile = join(dir, 'outside.mjs');
    await Promise.all([
      writeFile(join(modsDir, 'first.mjs'), 'export default { id: "first", apiVersion: 1, slots: {} };'),
      writeFile(join(modsDir, 'second.mjs'), 'export default { id: "second", apiVersion: 1, slots: {} };'),
      writeFile(outsideFile, 'export default { id: "escape", apiVersion: 1, slots: {} };'),
    ]);
    let symlinkCreated = false;
    try { await symlink(outsideFile, join(modsDir, 'escape.mjs')); symlinkCreated = true; } catch { /* OS without symlink privilege */ }

    let abortedDisposes = 0;
    const loadedFiles = [], controller = new AbortController(), registry = createModRegistry();
    const host = createModHost({
      registry,
      loadModule: async filePath => {
        loadedFiles.push(basename(filePath));
        controller.abort();
        return { default: mod('first', {}, { dispose: () => { abortedDisposes += 1; } }) };
      },
    });
    const outcome = await host.loadTrustedMods({ agentDir, trustedMods: ['escape', 'first', 'second'], signal: controller.signal });
    assert.deepEqual(outcome.loaded, []);
    assert.deepEqual(registry.listMods(), []);
    assert.equal(abortedDisposes, 1);
    assert.deepEqual(loadedFiles, ['first.mjs']);
    if (symlinkCreated) assert.equal(outcome.skipped.includes('escape.mjs'), true);
    host.dispose();
  });
});

test('host.dispose isolates throwing mod disposers and disposes every sibling exactly once', () => {
  const registry = createModRegistry();
  const warnings = [];
  const host = createModHost({ registry, warnings });
  const disposed = [];
  host.registerMod(mod('bad-dispose', { status: { text: 'a' } }, { dispose: () => { disposed.push('bad-dispose'); throw new Error('dispose failure'); } }));
  host.registerMod(mod('good-dispose', { status: { text: 'b' } }, { dispose: () => { disposed.push('good-dispose'); } }));
  host.dispose();
  host.dispose();
  assert.deepEqual(disposed, ['bad-dispose', 'good-dispose']);
  assert.deepEqual(registry.listMods(), []);
  assert.equal(host.disposed, true);
  assert.equal(warnings.filter(w => w.includes('bad-dispose')).length, 1);
  assert.equal(host.registerMod(mod('after-dispose')).ok, false);
});
