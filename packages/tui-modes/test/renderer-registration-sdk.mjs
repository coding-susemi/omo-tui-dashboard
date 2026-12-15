import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import tuiModes from '../extension.mjs';
import { ToolOverrideRevokedError, registerBuiltinRenderers } from '../src/renderer-registration.mjs';

function parseSdkPath(argv, env) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--sdk' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--sdk=')) return argv[i].slice(6);
  }
  return env.SENPI_SDK_PATH ?? '';
}

const sdkArg = parseSdkPath(process.argv.slice(2), process.env).trim();
if (!sdkArg) {
  console.error('ERROR: Missing explicit Senpi SDK path. Pass --sdk <path-to-senpi-bundle-index.js> or set SENPI_SDK_PATH.');
  process.exit(2);
}

const sdkPath = resolve(sdkArg);
if (!fs.existsSync(sdkPath)) {
  console.error(`ERROR: Senpi SDK bundle not found at ${sdkPath}`);
  process.exit(1);
}

const sdk = await import(pathToFileURL(sdkPath).href);
await sdk.initTheme('dark', false);

const originalCwd = process.cwd();
const savedEnv = { ...process.env };
const restoreEnv = () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
};

async function withSession(label, setup, body) {
  const dir = fs.mkdtempSync(join(tmpdir(), `tui-modes-sdk-${label}-`));
  let session;
  try {
    for (const k of Object.keys(process.env)) if (/^(HERDR_|OMO_|SENPI_|PI_)/.test(k)) delete process.env[k];
    for (const k of ['TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'OMO_CODING_AGENT_DIR', 'PI_CODING_AGENT_DIR', 'SENPI_CODING_AGENT_DIR']) {
      process.env[k] = dir;
    }
    process.chdir(dir);
    const theme = Object.freeze({ fg: (_k, t) => t, bg: (_k, t) => t, bold: t => t });
    let api, pi, widget, invalidations = 0, renders = 0, setThemeCalls = 0;
    const env = {}, notes = [], defs = [];
    const tui = { terminal: { columns: 120, rows: 25 }, invalidate() { invalidations++; widget?.invalidate(); }, requestRender() { renders++; } };
    const uiContext = {
      setHeader() {}, addAutocompleteProvider() { return () => {}; }, theme,
      setTheme() { setThemeCalls++; }, setStatus() {},
      setWidget(k, f) { if (k === 'tui-modes-summary') widget = f?.(tui, theme); },
      notify: t => notes.push(t),
    };
    const factory = p => {
      pi = p;
      const reg = p.registerTool;
      p.registerTool = d => { defs.push(d); return reg(d); };
      api = tuiModes(p, { agentDir: dir, env, platform: 'win32', host: {} });
    };
    const settingsManager = sdk.SettingsManager.inMemory();
    const opts = { cwd: dir, agentDir: dir, settingsManager };
    const resourceLoader = new sdk.DefaultResourceLoader({ ...opts, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true, extensionFactories: [factory] });
    await resourceLoader.reload();
    const sm = sdk.SessionManager.inMemory(dir);
    ({ session } = await sdk.createAgentSession({ ...opts, resourceLoader, sessionManager: sm, authStorage: sdk.AuthStorage.inMemory() }));
    const def = n => session.getToolDefinition(n);
    const ctxApi = {
      dir, session, def, env, notes, defs, theme,
      get api() { return api; }, get pi() { return pi; }, get widget() { return widget; },
      get invalidations() { return invalidations; }, get renders() { return renders; }, get setThemeCalls() { return setThemeCalls; },
      resetUiCounters() { invalidations = 0; renders = 0; },
      writeConfig: mode => fs.writeFileSync(join(dir, 'tui-modes.json'), JSON.stringify({ builtinToolRenderers: mode })),
    };
    await setup?.(ctxApi);
    await session.bindExtensions({ mode: 'tui', uiContext, onError: x => { throw new Error(`Extension error: ${x.error}`); } });
    const runner = session.extensionRunner;
    ctxApi.runner = runner;
    ctxApi.cmd = a => runner.getCommand('tui-mode').handler(a, runner.createCommandContext());
    ctxApi.tree = () => runner.emit({ type: 'session_tree' });
    const result = await body(ctxApi);
    await api.dispose();
    return result;
  } finally {
    try { await session?.dispose(); } finally {
      process.chdir(originalCwd);
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(fs.existsSync(dir), false, `temp dir must be removed: ${dir}`);
    }
  }
}

function trackIntervals() {
  const ticks = new Set();
  const start = globalThis.setInterval;
  const stop = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    const h = start(fn, ms, ...args);
    if (ms === 1000) ticks.add(h);
    return h;
  };
  globalThis.clearInterval = h => { ticks.delete(h); stop(h); };
  return {
    ticks,
    hasRef: () => [...ticks].some(h => h.hasRef?.() === true),
    restore() {
      for (const h of [...ticks]) stop(h);
      globalThis.setInterval = start;
      globalThis.clearInterval = stop;
    },
  };
}

// Probe A: default off, local theme/renderer commands, persistence, zero settings.json
const probeA = await withSession('probeA', null, async s => {
  const native = s.def('read');
  assert.equal(s.defs.length, 0);
  assert.equal(s.def('read'), native);
  const color = () => s.widget.render(120).join('').includes('\x1b[38;2;');
  assert.equal(color(), false);
  s.resetUiCounters();
  assert.equal((await s.cmd('theme oled')).ok, true);
  assert.equal(s.invalidations, 1);
  assert.ok(s.renders >= 1);
  assert.equal(color(), true);
  s.resetUiCounters();
  assert.equal((await s.cmd('renderer compact')).ok, true);
  assert.equal(s.invalidations, 1);
  assert.equal((await s.cmd('theme __proto__')).ok, false);
  assert.equal((await s.cmd('renderer bogus')).ok, false);
  await s.tree();
  const cur = await s.cmd('current');
  assert.equal(cur.theme, 'oled');
  assert.equal(cur.renderer, 'compact');
  assert.equal(s.setThemeCalls, 0);
  const paths = fs.readdirSync(s.dir, { recursive: true });
  assert.deepEqual(paths.filter(p => p.endsWith('settings.json')), []);
  return { ok: true, defs: s.defs.length, setThemeCalls: s.setThemeCalls };
});

// Probe B: opt-in standard -> stable tree -> off revocation (fail-closed + native render + reload restoration)
const probeB = await withSession('probeB', async s => {
  s.nativeRead = s.def('read');
  s.nativeBash = s.def('bash');
  s.guides = JSON.stringify(s.nativeRead.promptGuidelines);
  s.writeConfig('standard');
  s.env.OMO_TOOLS_VIA_DAEMON = 'bash';
}, async s => {
  const read = s.def('read');
  assert.equal(s.defs.length, 7);
  assert.equal(JSON.stringify(read.promptGuidelines), s.guides);
  assert.equal(s.def('bash'), s.nativeBash);
  assert.equal(s.def('edit').renderShell, 'self');
  assert.equal(s.def('powershell').exposure, 'eval');
  assert.equal(s.def('grep').exposure, 'eval');
  await s.tree();
  assert.equal(s.defs.length, 7);
  assert.equal(s.def('read'), read);
  s.writeConfig('off');
  await s.tree();
  await s.tree();
  assert.equal(s.defs.length, 7);
  assert.equal(s.notes.length, 2);
  assert.match(s.notes[1], /host cannot unregister.*\/reload.*bootstrapRuntime/);
  await assert.rejects(
    () => s.def('read').execute('tc-b', { path: 'sample' }),
    err => err instanceof ToolOverrideRevokedError && err.code === 'tool_override_revoked' && err.reason === 'off' && err.requiresReload === true,
  );
  const draw = d => d.renderCall({ path: 'sample' }, s.theme, { state: {}, cwd: s.dir }).render(90).join();
  assert.equal(draw(s.def('read')), draw(s.nativeRead));
  await s.session.reload();
  assert.equal(s.defs.length, 7);
  assert.notEqual(s.def('read').execute, read.execute);
  assert.equal(s.def('read').renderCall, s.nativeRead.renderCall);
  return { ok: true, defs: s.defs.length, notes: s.notes.length, restored: true };
});

// Probe C: real 1s bash timer final/cancel + daemon revoke + revoked repaint capture + tree/reload/dispose cleanup
const probeC = await withSession('probeC', async s => {
  s.nativeBash = s.def('bash');
  s.writeConfig('standard');
}, async s => {
  const tracker = trackIntervals();
  try {
    for (const end of ['final', 'cancel']) {
      await s.cmd('renderer off');
      const ctx = { executionStarted: true, state: {}, invalidate() {}, cwd: s.dir };
      const d = s.def('bash');
      d.renderCall({ command: 'fixture' }, s.theme, ctx);
      const render = isPartial => d.renderResult({ content: [{ type: 'text', text: 'fixture' }] }, { isPartial }, s.theme, ctx);
      assert.equal(s.api.activeTimers, 0);
      assert.equal(tracker.ticks.size, 0);
      render(true);
      assert.equal(s.api.activeTimers, 1);
      assert.equal(tracker.ticks.size, 1);
      assert.equal(tracker.hasRef(), false);
      await s.cmd('renderer compact');
      render(true);
      assert.equal(s.api.activeTimers, 1);
      assert.equal(tracker.ticks.size, 1);
      if (end === 'final') render(false);
      else await s.tree();
      assert.equal(s.api.activeTimers, 0);
      assert.equal(tracker.ticks.size, 0);
    }
    const last = s.def('bash');
    const ctx = { executionStarted: true, state: {}, invalidate() {}, cwd: s.dir };
    const partial = () => {
      last.renderCall({ command: 'fixture' }, s.theme, ctx);
      last.renderResult({ content: [{ type: 'text', text: 'fixture' }] }, { isPartial: true }, s.theme, ctx);
    };
    await s.cmd('renderer off');
    partial();
    assert.equal(s.api.activeTimers, 1);
    assert.equal(tracker.ticks.size, 1);
    assert.equal(tracker.hasRef(), false);

    s.env.OMO_TOOLS_VIA_DAEMON = 'bash';
    await s.tree();
    assert.equal(s.api.activeTimers, 0);
    assert.equal(tracker.ticks.size, 0);
    assert.ok(s.notes.some(n => /OMO_TOOLS_VIA_DAEMON.*\/reload/.test(n)));
    await assert.rejects(
      () => last.execute('tc-c', { command: 'echo blocked' }),
      err => err instanceof ToolOverrideRevokedError && err.reason === 'daemon',
    );

    // Revoked partial repaint MUST capture & unref interval and clean on tree/reload/dispose
    partial();
    assert.equal(s.api.activeTimers, 1);
    assert.equal(tracker.ticks.size, 1);
    assert.equal(tracker.hasRef(), false);
    assert.equal(ctx.state.interval, undefined);
    await s.tree();
    assert.equal(s.api.activeTimers, 0);
    assert.equal(tracker.ticks.size, 0);

    await s.session.reload();
    assert.equal(s.api.activeTimers, 0);
    assert.equal(tracker.ticks.size, 0);
    assert.notEqual(s.def('bash').execute, last.execute);
    assert.equal(s.def('bash').renderCall, s.nativeBash.renderCall);
    assert.equal(registerBuiltinRenderers({ pi: {}, builtinToolRenderers: 'standard' }).skipped, 'no-engine');
    return { ok: true, restored: true, leakedTimers: tracker.ticks.size };
  } finally {
    tracker.restore();
  }
});

// Probe D: partial -> off -> repaint -> standard -> tree -> compact -> final -> dispose
const probeD = await withSession('probeD', async s => {
  s.writeConfig('standard');
}, async s => {
  const tracker = trackIntervals();
  try {
    const last = s.def('bash');
    const ctx = { executionStarted: true, state: {}, invalidate() {}, cwd: s.dir };
    const partial = () => {
      last.renderCall({ command: 'fixture' }, s.theme, ctx);
      last.renderResult({ content: [{ type: 'text', text: 'fixture' }] }, { isPartial: true }, s.theme, ctx);
    };
    await s.cmd('renderer off');
    partial();
    assert.equal(s.api.activeTimers, 1);
    assert.equal(tracker.ticks.size, 1);
    assert.equal(tracker.hasRef(), false);

    s.writeConfig('off');
    await s.tree();
    assert.equal(s.api.activeTimers, 0);
    assert.equal(tracker.ticks.size, 0);

    partial();
    assert.equal(s.api.activeTimers, 1);
    assert.equal(tracker.ticks.size, 1);
    assert.equal(tracker.hasRef(), false);
    assert.equal(ctx.state.interval, undefined);

    s.writeConfig('standard');
    await s.tree();
    await s.cmd('renderer compact');
    s.def('bash').renderResult({ content: [{ type: 'text', text: 'done' }] }, { isPartial: false }, s.theme, ctx);
    assert.equal(s.api.activeTimers, 0);
    assert.equal(tracker.ticks.size, 0);
    assert.equal(tracker.hasRef(), false);
    return { ok: true, leakedTimers: tracker.ticks.size };
  } finally {
    tracker.restore();
  }
});

console.log(JSON.stringify({ ok: true, sdkPath, probeA, probeB, probeC, probeD }, null, 2));
