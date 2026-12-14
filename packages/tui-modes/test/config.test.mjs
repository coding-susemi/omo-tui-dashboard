import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile as readFileAsync, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_VERSION, DEFAULT_CONFIG, RESERVED_SHORTCUTS, loadConfig, resolveConfigPath, resolveProjectTrust, validateConfig,
} from '../src/config.mjs';

const enoent = path => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
const mapReader = (files, calls = []) => async path => {
  calls.push(path);
  if (!(path in files)) throw enoent(path);
  return files[path];
};
async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tui-modes-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('DEFAULT_CONFIG pins the version-1 schema defaults with the side panel off', () => {
  assert.equal(CONFIG_VERSION, 1);
  assert.deepEqual(DEFAULT_CONFIG, {
    version: 1, preset: 'standard', enabledMods: [], trustedMods: [], builtinToolRenderers: 'off', footerMode: 'native',
    panel: { enabled: false, minColumns: 120 }, themePreset: 'default', layoutPreset: 'default',
    keybindings: { cycle: 'alt+m', overlay: 'alt+g', panel: 'alt+o' },
  });
  assert.equal(DEFAULT_CONFIG.panel.enabled, false);
  assert.ok(Object.isFrozen(DEFAULT_CONFIG) && Object.isFrozen(DEFAULT_CONFIG.panel));
  assert.ok(Object.isFrozen(RESERVED_SHORTCUTS) && RESERVED_SHORTCUTS.includes('ctrl+o') && RESERVED_SHORTCUTS.includes('alt+v'));
  assert.deepEqual(validateConfig(DEFAULT_CONFIG), { config: DEFAULT_CONFIG, warnings: [], valid: true });
});

test('validateConfig keeps valid overrides that differ from every default', () => {
  const raw = {
    version: 1, preset: 'side-panel', enabledMods: ['alpha-1', 'beta-2'], trustedMods: ['mod-x'],
    builtinToolRenderers: 'compact', footerMode: 'replace', panel: { enabled: true, minColumns: 80 },
    themePreset: 'oled', layoutPreset: 'cozy', keybindings: { cycle: 'alt+x', overlay: 'alt+z', panel: 'alt+w' },
  };
  assert.deepEqual(validateConfig(raw), { config: raw, warnings: [], valid: true });
});

test('validateConfig rejects every reserved shortcut and falls back per binding', () => {
  for (const shortcut of RESERVED_SHORTCUTS) {
    const result = validateConfig({ keybindings: { cycle: shortcut } });
    assert.equal(result.config.keybindings.cycle, 'alt+m', shortcut);
    assert.equal(result.valid, false, shortcut);
    assert.equal(result.warnings.length, 1, shortcut);
  }
  const mixed = validateConfig({ keybindings: { cycle: 'Ctrl+O', overlay: 'alt+v', panel: 'alt+w' } });
  assert.deepEqual(mixed.config.keybindings, { cycle: 'alt+m', overlay: 'alt+g', panel: 'alt+w' });
  assert.equal(mixed.valid, false);
  assert.equal(mixed.warnings.length, 2);
  assert.match(mixed.warnings[0], /keybindings\.cycle.*reserved.*Ctrl\+O/);
  assert.match(mixed.warnings[1], /keybindings\.overlay.*reserved.*alt\+v/);
  assert.equal(validateConfig({ keybindings: { cycle: 'Shift+Ctrl+D' } }).config.keybindings.cycle, 'alt+m');
  assert.equal(validateConfig({ keybindings: { cycle: '' } }).config.keybindings.cycle, 'alt+m');
});

test('validateConfig enforces panel bounds, enumerations, id grammar and unknown keys', () => {
  const bounds = [[40, 40, true], [300, 300, true], [39, 120, false], [301, 120, false], [120.5, 120, false], ['80', 120, false]];
  for (const [minColumns, expected, valid] of bounds) {
    const result = validateConfig({ panel: { minColumns } });
    assert.equal(result.config.panel.minColumns, expected, String(minColumns));
    assert.equal(result.valid, valid, String(minColumns));
    assert.equal(result.warnings.length, valid ? 0 : 1, String(minColumns));
  }
  for (const mode of ['off', 'standard', 'minimal', 'compact', 'verbose']) assert.equal(validateConfig({ builtinToolRenderers: mode }).valid, true, mode);
  assert.equal(validateConfig({ builtinToolRenderers: 'verbose2' }).config.builtinToolRenderers, 'off');
  for (const mode of ['native', 'replace']) assert.equal(validateConfig({ footerMode: mode }).valid, true, mode);
  assert.equal(validateConfig({ footerMode: 'custom' }).config.footerMode, 'native');
  const maxId = 'a' + 'b'.repeat(40);
  for (const id of ['a', 'Bad', '-bad', 'bad_1', '1bad', 'a' + 'b'.repeat(41)]) {
    const result = validateConfig({ preset: id, themePreset: id, layoutPreset: id });
    assert.deepEqual([result.config.preset, result.config.themePreset, result.config.layoutPreset], ['standard', 'default', 'default'], id);
    assert.equal(result.warnings.length, 3, id);
  }
  const max = validateConfig({ preset: maxId, themePreset: maxId, layoutPreset: maxId });
  assert.deepEqual([max.config.preset, max.config.themePreset, max.config.layoutPreset], [maxId, maxId, maxId]);
  assert.equal(max.valid, true);
  const mods = validateConfig({ enabledMods: ['mod-a', 'BAD', 'mod-a', 'x'], trustedMods: 'mod-a' });
  assert.deepEqual(mods.config.enabledMods, ['mod-a']);
  assert.deepEqual(mods.config.trustedMods, []);
  assert.equal(mods.warnings.length, 4);
  const extra = validateConfig({ version: 2, unknownKey: true, panel: { extra: 1 }, keybindings: { extra: 'alt+x' } });
  assert.equal(extra.config.version, 1);
  assert.equal(extra.valid, false);
  assert.equal(extra.warnings.length, 4);
  for (const raw of [null, [], 'text', 5]) {
    const result = validateConfig(raw);
    assert.deepEqual(result.config, DEFAULT_CONFIG);
    assert.equal(result.valid, false);
    assert.equal(result.warnings.length, 1);
  }
});

test('loadConfig falls back to defaults with warnings for corrupt or non-object JSON', async () => {
  const agentDir = join(tmpdir(), 'tui-modes-map-agent');
  const cwd = join(tmpdir(), 'tui-modes-map-project');
  const agentConfig = join(agentDir, 'tui-modes.json');
  const corrupt = await loadConfig({ agentDir, cwd, projectTrusted: false, readFile: mapReader({ [agentConfig]: '{"version":1,' }) });
  assert.deepEqual(corrupt.config, DEFAULT_CONFIG);
  assert.equal(corrupt.source, agentConfig);
  assert.equal(corrupt.valid, false);
  assert.equal(corrupt.warnings.length, 1);
  assert.match(corrupt.warnings[0], /invalid JSON/);
  const nonObject = await loadConfig({ agentDir, cwd, projectTrusted: false, readFile: mapReader({ [agentConfig]: '[]' }) });
  assert.deepEqual([nonObject.config, nonObject.valid, nonObject.warnings.length], [DEFAULT_CONFIG, false, 1]);
  assert.deepEqual(await loadConfig({ agentDir, cwd, projectTrusted: false, readFile: mapReader({}) }), {
    config: DEFAULT_CONFIG, source: 'default', warnings: [], valid: true,
  });
});

test('loadConfig prefers the agent config and reads the project config only when trusted', async () => {
  const agentDir = join(tmpdir(), 'tui-modes-map-agent');
  const cwd = join(tmpdir(), 'tui-modes-map-project');
  const agentConfig = join(agentDir, 'tui-modes.json');
  const projectConfig = join(cwd, '.omo', 'tui-modes.json');
  const agentRaw = JSON.stringify({ panel: { enabled: true, minColumns: 100 } });
  const projectRaw = JSON.stringify({ panel: { enabled: true, minColumns: 70 } });
  const both = await loadConfig({ agentDir, cwd, projectTrusted: true, readFile: mapReader({ [agentConfig]: agentRaw, [projectConfig]: projectRaw }) });
  assert.deepEqual([both.source, both.config.panel.minColumns, both.valid], [agentConfig, 100, true]);
  const projectOnly = await loadConfig({ agentDir, cwd, projectTrusted: true, readFile: mapReader({ [projectConfig]: projectRaw }) });
  assert.deepEqual([projectOnly.source, projectOnly.config.panel.minColumns], [projectConfig, 70]);
  const calls = [];
  const untrusted = await loadConfig({ agentDir, cwd, projectTrusted: false, readFile: mapReader({ [projectConfig]: projectRaw }, calls) });
  assert.deepEqual(untrusted, { config: DEFAULT_CONFIG, source: 'default', warnings: [], valid: true });
  assert.deepEqual(calls, [agentConfig]);
  const files = { [agentConfig]: JSON.stringify({ panel: { minColumns: 88 } }) };
  const fresh = mapReader(files);
  assert.equal((await loadConfig({ agentDir, cwd, projectTrusted: false, readFile: fresh })).config.panel.minColumns, 88);
  files[agentConfig] = JSON.stringify({ panel: { minColumns: 99 } });
  assert.equal((await loadConfig({ agentDir, cwd, projectTrusted: false, readFile: fresh })).config.panel.minColumns, 99);
});

test('resolveConfigPath selects the agent file, then a trusted project file, then the agent fallback path', async t => {
  const root = await tempDir(t);
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  const agentConfig = join(agentDir, 'tui-modes.json');
  const projectConfig = join(cwd, '.omo', 'tui-modes.json');
  await mkdir(join(cwd, '.omo'), { recursive: true });
  assert.deepEqual(resolveConfigPath({ agentDir, cwd, projectTrusted: true }), { path: agentConfig, source: 'default' });
  await writeFile(projectConfig, '{}');
  assert.deepEqual(resolveConfigPath({ agentDir, cwd, projectTrusted: false }), { path: agentConfig, source: 'default' });
  assert.deepEqual(resolveConfigPath({ agentDir, cwd, projectTrusted: true }), { path: projectConfig, source: 'project' });
  await mkdir(agentDir, { recursive: true });
  await writeFile(agentConfig, '{}');
  assert.deepEqual(resolveConfigPath({ agentDir, cwd, projectTrusted: true }), { path: agentConfig, source: 'agent' });
});

test('resolveProjectTrust prefers ctx.isProjectTrusted and fails closed on any non-true answer', async () => {
  let reads = 0;
  const readFile = async () => {
    reads++;
    return '{"defaultProjectTrust":"always"}';
  };
  const cases = [
    [{ isProjectTrusted: () => true }, true],
    [{ isProjectTrusted: () => false }, false],
    [{ isProjectTrusted: () => 'yes' }, false],
    [{ isProjectTrusted: () => { throw new Error('boom'); } }, false],
  ];
  for (const [ctx, expected] of cases) {
    const result = await resolveProjectTrust({ ctx, agentDir: join(tmpdir(), 'agent'), cwd: join(tmpdir(), 'project'), readFile });
    assert.equal(result, expected);
  }
  assert.equal(reads, 0);
});

test('resolveProjectTrust matches the nearest canonical parent decision and lets deny veto wider trust', async t => {
  const root = await tempDir(t);
  const agentDir = join(root, 'agent');
  const workspace = join(root, 'work');
  const child = join(workspace, 'pkg', 'app');
  await mkdir(agentDir, { recursive: true });
  await mkdir(child, { recursive: true });
  const [canonicalRoot, canonicalWorkspace, canonicalChild] = await Promise.all([realpath(root), realpath(workspace), realpath(child)]);
  const trustPath = join(agentDir, 'trust.json');
  const settingsPath = join(agentDir, 'settings.json');
  const writeTrust = entries => writeFile(trustPath, JSON.stringify(entries));
  const writeSettings = defaultProjectTrust => writeFile(settingsPath, JSON.stringify({ defaultProjectTrust }));
  const decide = () => resolveProjectTrust({ agentDir, cwd: child });
  await writeTrust({ [canonicalWorkspace]: true });
  assert.equal(await decide(), true);
  await writeTrust({ [canonicalWorkspace]: true, [canonicalChild]: false });
  assert.equal(await decide(), false);
  await writeTrust({ [canonicalWorkspace]: false, [canonicalChild]: true });
  assert.equal(await decide(), true);
  await writeTrust({ [canonicalWorkspace]: false, [canonicalRoot]: true });
  await writeSettings('always');
  assert.equal(await decide(), false);
  await writeTrust({ [canonicalChild]: true });
  assert.equal(await resolveProjectTrust({ agentDir, cwd: join(workspace, 'pkg', '..', 'pkg', 'app') }), true);
  await writeTrust({ [canonicalWorkspace]: true, [canonicalChild]: null });
  await writeSettings('always');
  assert.equal(await decide(), true);
  await writeSettings('ask');
  assert.equal(await decide(), false);
});

test('resolveProjectTrust applies defaultProjectTrust only without a saved decision and fails closed on a corrupt store', async t => {
  const root = await tempDir(t);
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const trustPath = join(agentDir, 'trust.json');
  const settingsPath = join(agentDir, 'settings.json');
  for (const [value, expected] of [['always', true], ['ask', false], ['never', false], ['bogus', false]]) {
    await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: value }));
    await rm(trustPath, { force: true });
    assert.equal(await resolveProjectTrust({ agentDir, cwd }), expected, value);
  }
  await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: 'always' }));
  await writeFile(trustPath, '{broken');
  assert.equal(await resolveProjectTrust({ agentDir, cwd }), false);
  await writeFile(trustPath, JSON.stringify({ [await realpath(cwd)]: 'yes' }));
  assert.equal(await resolveProjectTrust({ agentDir, cwd }), false);
  await writeFile(trustPath, 'null');
  assert.equal(await resolveProjectTrust({ agentDir, cwd }), false);
  await rm(trustPath, { force: true });
  await writeFile(settingsPath, '{broken');
  assert.equal(await resolveProjectTrust({ agentDir, cwd }), false);
});

test('loadConfig applies resolved project trust when projectTrusted is omitted and leaves settings.json untouched', async t => {
  const root = await tempDir(t);
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  const projectConfig = join(cwd, '.omo', 'tui-modes.json');
  const settingsPath = join(agentDir, 'settings.json');
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, '.omo'), { recursive: true });
  await writeFile(projectConfig, JSON.stringify({ panel: { minColumns: 77 } }));
  const deniedSettings = '{"defaultProjectTrust":"never"}';
  await writeFile(settingsPath, deniedSettings);
  assert.deepEqual(await loadConfig({ agentDir, cwd }), { config: DEFAULT_CONFIG, source: 'default', warnings: [], valid: true });
  assert.equal(await readFileAsync(settingsPath, 'utf8'), deniedSettings);
  const allowedSettings = '{"defaultProjectTrust":"always"}';
  await writeFile(settingsPath, allowedSettings);
  const allowed = await loadConfig({ agentDir, cwd });
  assert.deepEqual([allowed.source, allowed.config.panel.minColumns, allowed.valid], [projectConfig, 77, true]);
  assert.equal(await readFileAsync(settingsPath, 'utf8'), allowedSettings);
});

test('validateConfig ignores prototype-polluting JSON keys without touching Object.prototype', () => {
  const raw = JSON.parse('{"__proto__":{"polluted":true},"keybindings":{"__proto__":{"polluted":true}}}');
  const result = validateConfig(raw);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(result.config, DEFAULT_CONFIG);
  assert.equal(result.valid, false);
  assert.ok(result.warnings.some(warning => warning.includes('__proto__')));
});
