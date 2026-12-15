import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import tuiModes from '../extension.mjs';

const { values } = parseArgs({ options: { sdk: { type: 'string' } } });
assert.ok(values.sdk, 'Pass --sdk <Senpi bundle index.js>');
const sdk = await import(pathToFileURL(values.sdk));
await sdk.initTheme('dark', false);
const cwd = process.cwd();
const env = { ...process.env };
const dir = mkdtempSync(join(tmpdir(), 'tui-modes-sdk-clock-'));
const widgets = new Map();
let session, history;
try {
  for (const key of Object.keys(process.env)) if (/^(HERDR_|OMO_|SENPI_|PI_)/.test(key)) delete process.env[key];
  for (const key of ['TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'OMO_CODING_AGENT_DIR',
    'PI_CODING_AGENT_DIR', 'SENPI_CODING_AGENT_DIR']) process.env[key] = dir;
  process.chdir(dir);
  const mods = join(dir, 'tui-mods');
  mkdirSync(mods);
  writeFileSync(join(dir, 'tui-modes.json'), JSON.stringify({ trustedMods: ['clock'], enabledMods: ['clock'] }));
  const helper = join(mods, 'history.js');
  writeFileSync(helper, 'export const history = [];');
  ({ history } = await import(pathToFileURL(helper)));
  const save = version => writeFileSync(join(mods, 'clock.mjs'), `
    import { history } from './history.js';
    const activation = { url: import.meta.url, disposed: 0 };
    history.push(activation);
    const label = await Promise.resolve('${version}');
    export default { id: 'clock', apiVersion: 1,
      slots: { widget: { render: () => activation.disposed ? 'dead' : label } },
      dispose() { activation.disposed++; } };
  `);
  save('v1');
  const opts = { cwd: dir, agentDir: dir, settingsManager: sdk.SettingsManager.inMemory() };
  const resourceLoader = new sdk.DefaultResourceLoader({
    ...opts, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
    extensionFactories: [pi => { tuiModes(pi, { agentDir: dir, env: {}, host: {} }); }],
  });
  await resourceLoader.reload();
  ({ session } = await sdk.createAgentSession({ ...opts, resourceLoader,
    sessionManager: sdk.SessionManager.inMemory(dir), authStorage: sdk.AuthStorage.inMemory() }));
  const notes = [];
  const tui = { terminal: { columns: 120, rows: 25 }, invalidate() {}, requestRender() {} };
  const uiContext = {
    theme: { fg: (_, t) => t, bg: (_, t) => t, bold: t => t },
    setHeader() {}, setStatus() {}, addAutocompleteProvider() { return () => {}; },
    notify: text => notes.push(text),
    setWidget(key, factory) {
      if (factory) widgets.set(key, factory(tui, uiContext.theme));
      else widgets.delete(key);
    },
  };
  await session.bindExtensions({ mode: 'tui', uiContext, onError: event => assert.fail(event.error) });
  const clock = () => widgets.get('tui-modes:mod:clock');
  const check = (version, index) => {
    assert.deepEqual(notes, []);
    assert.deepEqual(clock().render(120), [version]);
    assert.deepEqual(history.map(record => record.disposed), [...Array(index).fill(1), 0]);
  };
  check('v1', 0);
  const reload = async () => {
    const old = clock();
    await session.reload();
    assert.deepEqual(old.render(120), []);
  };
  for (let i = 1; i <= 10; i++) {
    await reload();
    check('v1', i);
  }
  const identities = new Set(history.map(record => record.url));
  assert.ok(identities.size <= 2, `unchanged clock used ${identities.size} ESM identities`);
  save('v2');
  await reload();
  check('v2', 11);
  save('v1');
  await reload();
  check('v1', 12);
  assert.ok(identities.has(history.at(-1).url));
  console.log({ unchangedIdentities: identities.size, reloads: 12, notes });
} finally {
  try { await session?.dispose(); } finally {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  }
}
assert.deepEqual(history.map(record => record.disposed), Array(13).fill(1));
assert.equal(widgets.size, 0);
console.log({ disposals: history.length, widgets: widgets.size, removed: dir });
