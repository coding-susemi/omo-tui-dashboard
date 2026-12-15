import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { createComponentSurface } from '../../todo/src/native-host.mjs';
import tuiModes from '../extension.mjs';
import { isComponent, visibleWidth } from '../src/renderers.mjs';
import {
  BOUNDARY_WARNING,
  NOTICE_ENTRY_TYPE,
  STATUS_ENTRY_TYPE,
  ToolOverrideRevokedError,
  isSameStatusEntry,
  parseDaemonTools,
  registerBuiltinRenderers,
} from '../src/renderer-registration.mjs';
import {
  LAYOUT_PRESETS,
  LAYOUT_PRESET_NAMES,
  THEME_PRESETS,
  THEME_PRESET_NAMES,
  createDynamicLocalTheme,
  createLocalTheme,
  resolveLayoutPreset,
  resolveThemePreset,
} from '../src/theme-presets.mjs';

const TOKEN_CODES = Object.freeze({
  text: 252, accent: 39, muted: 245, dim: 240, success: 42, error: 196, warning: 214,
  border: 244, borderAccent: 39, borderMuted: 238, toolTitle: 75, toolOutput: 250,
  customMessageLabel: 39, customMessageBg: 235,
});

function makeStubBaseTheme() {
  return Object.freeze({
    appearance: 'dark',
    colors: Object.freeze({ accent: '#38bdf8', text: '#f8fafc' }),
    fg: (token, text) => `\x1b[38;5;${TOKEN_CODES[token] ?? 252}m${text}\x1b[39m`,
    bg: (token, text) => `\x1b[48;5;${TOKEN_CODES[token] ?? 235}m${text}\x1b[49m`,
    bold: text => `\x1b[1m${text}\x1b[22m`,
    italic: text => `\x1b[3m${text}\x1b[23m`,
    underline: text => `\x1b[4m${text}\x1b[24m`,
    strikethrough: text => `\x1b[9m${text}\x1b[29m`,
  });
}

function makeFakeShellToolDef(name) {
  return {
    name,
    label: name,
    description: `${name} tool`,
    exposure: 'eval',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    renderCall(args, _theme, context) {
      const state = context.state;
      if (context.executionStarted && state.startedAt === undefined) {
        state.startedAt = Date.now();
        state.endedAt = undefined;
      }
      return {
        text: `$ ${args?.command ?? ''}`,
        invalidate() {},
        render() { return [this.text]; },
      };
    },
    renderResult(result, options, _theme, context) {
      const state = context.state;
      if (state.startedAt !== undefined && options.isPartial && !state.interval) {
        state.interval = setInterval(() => context.invalidate?.(), 1000);
      }
      if (!options.isPartial || options.isError || context.isError) {
        state.endedAt ??= Date.now();
        if (state.interval) {
          clearInterval(state.interval);
          state.interval = undefined;
        }
      }
      const line = result?.content?.[0]?.text ?? (options.isPartial ? 'running' : 'done');
      return {
        invalidate() {},
        render() { return [`native:${name}:${line}`]; },
      };
    },
  };
}

function makeFakeEngine({ includePowerShellDef = true, includePowerShellTool = false } = {}) {
  const mk = (name, extra = {}) => () => ({
    name,
    label: name,
    description: `${name} desc`,
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    execute: async () => ({ content: [{ type: 'text', text: `${name}:ok` }] }),
    renderCall: () => ({ invalidate() {}, render: () => [`native-call:${name}`] }),
    renderResult: () => ({ invalidate() {}, render: () => [`native-res:${name}`] }),
    ...extra,
  });
  return {
    createReadToolDefinition: mk('read', { promptSnippet: 'Read file' }),
    createBashToolDefinition: () => makeFakeShellToolDef('bash'),
    createEditToolDefinition: mk('edit', { renderShell: 'self' }),
    createWriteToolDefinition: mk('write'),
    createFindToolDefinition: mk('find'),
    createGrepToolDefinition: mk('grep', { exposure: 'eval' }),
    createLsToolDefinition: mk('ls'),
    ...(includePowerShellDef ? { createPowerShellToolDefinition: () => makeFakeShellToolDef('powershell') } : {}),
    ...(includePowerShellTool ? {
      createPowerShellTool: () => ({
        name: 'powershell',
        label: 'powershell',
        description: 'Execute PowerShell commands',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
        execute: async () => ({ content: [{ type: 'text', text: 'ps:ok' }] }),
        promptSnippet: 'Execute PowerShell commands',
        promptGuidelines: ['PI_* env vars = current model + session details.'],
      }),
    } : {}),
  };
}

function makeFakePi({ engine, allTools = [] } = {}) {
  const registeredTools = new Map();
  const registeredEntries = new Map();
  return {
    engine,
    registeredTools,
    registeredEntries,
    getAllTools: () => allTools,
    registerTool: def => { registeredTools.set(def.name, def); },
    registerEntryRenderer: (customType, renderer, options) => {
      registeredEntries.set(customType, { renderer, options });
    },
  };
}

test('local theme palettes and layouts never mutate baseTheme and produce distinct palettes', () => {
  assert.deepEqual(THEME_PRESET_NAMES, ['default', 'high-contrast', 'muted', 'oled']);
  assert.deepEqual(LAYOUT_PRESET_NAMES, ['cozy', 'compact', 'roomy']);
  assert.equal(resolveThemePreset('OLED'), 'oled');
  assert.equal(resolveThemePreset('unknown'), 'default');
  assert.equal(resolveLayoutPreset('default'), LAYOUT_PRESETS.cozy);
  assert.equal(resolveLayoutPreset('compact'), LAYOUT_PRESETS.compact);
  assert.equal(resolveLayoutPreset('roomy'), LAYOUT_PRESETS.roomy);
  assert.equal(resolveLayoutPreset('bad'), LAYOUT_PRESETS.cozy);

  const base = makeStubBaseTheme();
  const renderedAccent = new Set();
  for (const name of THEME_PRESET_NAMES) {
    const local = createLocalTheme(base, name);
    assert.equal(local.preset, name);
    assert.equal(local.palette, THEME_PRESETS[name]);
    renderedAccent.add(local.fg('accent', 'Todo [1]'));
    assert.equal(visibleWidth(local.fg('accent', '작업 1')), visibleWidth('작업 1'));
  }
  assert.equal(renderedAccent.size, 4, 'each palette should style accent distinctly');
  assert.match(createLocalTheme(base, 'oled').bg('customMessageBg', 'card'), /\x1b\[48;2;0;0;0m/);

  // Dynamic theme reflects live preset changes and tolerates throwing mod hooks
  let active = 'default';
  let mod = null;
  const dyn = createDynamicLocalTheme({ getBaseTheme: () => base, getThemePreset: () => active, getModTheme: () => mod });
  assert.equal(dyn.preset, 'default');
  active = 'oled';
  assert.equal(dyn.preset, 'oled');
  assert.equal(dyn.appearance, 'dark');
  mod = { fg() { throw new Error('bad mod theme'); } };
  assert.match(dyn.fg('accent', 'safe'), /safe/);
});

test('default off skips builtin tool overrides while registering owned entry renderers with replaces', () => {
  const pi = makeFakePi({ engine: makeFakeEngine() });
  const warnings = [];
  let themePreset = 'default';
  let preset = 'standard';

  const reg = registerBuiltinRenderers({
    pi,
    cwd: process.cwd(),
    env: {},
    getPreset: () => 'off',
    getRevision: () => 1,
    getThemePreset: () => themePreset,
    onWarning: msg => warnings.push(msg),
  });

  assert.equal(reg.skipped, 'off');
  assert.deepEqual(reg.tools, []);
  assert.equal(pi.registeredTools.size, 0);
  assert.equal(warnings.length, 0);
  assert.deepEqual(reg.entries, [STATUS_ENTRY_TYPE, NOTICE_ENTRY_TYPE]);

  const statusReg = pi.registeredEntries.get(STATUS_ENTRY_TYPE);
  assert.equal(typeof statusReg.options?.replaces, 'function');
  assert.equal(isSameStatusEntry({ customType: STATUS_ENTRY_TYPE, data: { key: 'a' } }, { customType: STATUS_ENTRY_TYPE, data: { key: 'a' } }), true);
  assert.equal(isSameStatusEntry({ customType: STATUS_ENTRY_TYPE, data: { key: 'a' } }, { customType: STATUS_ENTRY_TYPE, data: { key: 'b' } }), false);
  assert.equal(isSameStatusEntry({ customType: STATUS_ENTRY_TYPE, data: { key: 'a' } }, { customType: NOTICE_ENTRY_TYPE, data: { key: 'a' } }), false);

  // Owned entry renderers sanitize untrusted text, obey width, and rebuild on invalidate/theme switch
  const base = makeStubBaseTheme();
  const comp = statusReg.renderer(
    { customType: STATUS_ENTRY_TYPE, data: { title: '한글\x1b[31m상태', message: 'token=supersecret123456', key: 'k1' } },
    { expanded: true },
    base,
    {},
  );
  assert.equal(isComponent(comp), true);
  const defaultLines = comp.render(28);
  for (const line of defaultLines) assert.ok(visibleWidth(line) <= 28, `overflow: ${line}`);
  assert.equal(defaultLines.join('\n').includes('supersecret123456'), false);

  themePreset = 'oled';
  comp.invalidate();
  const oledLines = comp.render(28);
  assert.notDeepEqual(oledLines, defaultLines);
  assert.match(oledLines[0], /\x1b\[48;2;0;0;0m/);

  // Notice entry renders cleanly too
  const noticeReg = pi.registeredEntries.get(NOTICE_ENTRY_TYPE);
  assert.equal(noticeReg.options, undefined);
  const noticeComp = noticeReg.renderer({ customType: NOTICE_ENTRY_TYPE, data: { title: 'Notice', message: 'Policy boundary', level: 'warning' } }, {}, base, {});
  assert.match(noticeComp.render(60).join('\n'), /Policy boundary/);
  assert.equal(preset, 'standard');
});

test('missing pi.engine returns skipped no-engine without throwing or registering tools', () => {
  const pi = makeFakePi({ engine: undefined });
  const reg = registerBuiltinRenderers({
    pi,
    cwd: process.cwd(),
    env: {},
    builtinToolRenderers: 'compact',
    getPreset: () => 'compact',
    getRevision: () => 1,
    getThemePreset: () => 'default',
  });
  assert.equal(reg.skipped, 'no-engine');
  assert.deepEqual(reg.tools, []);
  assert.equal(pi.registeredTools.size, 0);
  assert.deepEqual(reg.entries, [STATUS_ENTRY_TYPE, NOTICE_ENTRY_TYPE]);
});

test('opt-in registration guards OMO_TOOLS_VIA_DAEMON, copies promptGuidelines, keeps metadata, emits boundary warning once, and covers powershell on win32', () => {
  assert.deepEqual([...parseDaemonTools({ OMO_TOOLS_VIA_DAEMON: ' bash , powershell ' })], ['bash', 'powershell']);
  assert.deepEqual([...parseDaemonTools({})], []);

  const allTools = [
    { name: 'read', promptSnippet: 'Read host snippet', promptGuidelines: ['Use read before editing files.'] },
    { name: 'bash', promptGuidelines: ['Use bash for shell commands.'] },
    { name: 'edit', renderShell: 'self', promptGuidelines: ['Use edit for surgical edits.'] },
    { name: 'powershell', exposure: 'eval', promptGuidelines: ['Use powershell on Windows.'] },
  ];
  const pi = makeFakePi({ engine: makeFakeEngine({ includePowerShellDef: false, includePowerShellTool: true }), allTools });
  const warnings = [];

  const regWin = registerBuiltinRenderers({
    pi,
    cwd: process.cwd(),
    env: { OMO_TOOLS_VIA_DAEMON: 'bash' },
    platform: 'win32',
    builtinToolRenderers: 'compact',
    getPreset: () => 'compact',
    getRevision: () => 1,
    getThemePreset: () => 'default',
    onWarning: msg => warnings.push(msg),
  });

  assert.equal(regWin.skipped, null);
  assert.equal(regWin.skippedTools.bash, 'daemon');
  assert.equal(pi.registeredTools.has('bash'), false);
  assert.equal(pi.registeredTools.has('powershell'), true);
  assert.equal(pi.registeredTools.get('powershell').exposure, 'eval');
  assert.deepEqual(pi.registeredTools.get('powershell').promptGuidelines, ['Use powershell on Windows.']);
  assert.deepEqual(pi.registeredTools.get('read').promptGuidelines, ['Use read before editing files.']);
  assert.equal(pi.registeredTools.get('read').promptSnippet, 'Read host snippet');
  assert.equal(typeof pi.registeredTools.get('read').execute, 'function');
  assert.ok(pi.registeredTools.get('read').parameters);
  assert.equal(pi.registeredTools.get('edit').renderShell, 'self');
  assert.equal(pi.registeredTools.get('grep').exposure, 'eval');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], BOUNDARY_WARNING);
  assert.match(warnings[0], /lacks bootstrapRuntime/);

  // Re-registering on the same pi emits boundary warning at most once
  const regSecond = registerBuiltinRenderers({
    pi,
    cwd: process.cwd(),
    env: { OMO_TOOLS_VIA_DAEMON: 'bash' },
    platform: 'win32',
    builtinToolRenderers: 'compact',
    getPreset: () => 'compact',
    getRevision: () => 2,
    getThemePreset: () => 'default',
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(warnings.length, 1);
  assert.equal(regSecond.warnings.length, 0);

  // On linux without powershell in getAllTools, powershell is not registered
  const piLinux = makeFakePi({ engine: makeFakeEngine(), allTools: [{ name: 'read' }] });
  const regLinux = registerBuiltinRenderers({
    pi: piLinux,
    cwd: process.cwd(),
    env: {},
    platform: 'linux',
    builtinToolRenderers: 'compact',
    getPreset: () => 'compact',
    getRevision: () => 1,
    getThemePreset: () => 'default',
  });
  assert.equal(piLinux.registeredTools.has('powershell'), false);
  assert.equal(piLinux.registeredTools.has('bash'), true);
  assert.equal(piLinux.registeredTools.get('bash').exposure, 'eval');
  regWin.dispose();
  regLinux.dispose();
});

test('mid-partial preset switch pins native createShellRenderers 1s timer and cleans it on final, error, and dispose', () => {
  const pi = makeFakePi({ engine: makeFakeEngine() });
  let preset = 'off';
  let revision = 1;
  const reg = registerBuiltinRenderers({
    pi,
    cwd: process.cwd(),
    env: {},
    platform: 'win32',
    builtinToolRenderers: 'standard',
    getPreset: () => preset,
    getRevision: () => revision,
    getThemePreset: () => 'default',
  });

  const bashTool = pi.registeredTools.get('bash');
  const base = makeStubBaseTheme();
  const rawState = {};
  const ctx = { executionStarted: true, state: rawState, invalidate() {} };

  // Start partial bash in native mode -> starts 1s interval
  bashTool.renderCall({ command: 'sleep 2' }, base, ctx);
  const p1 = bashTool.renderResult({ content: [{ type: 'text', text: 'tick-1' }] }, { isPartial: true }, base, ctx);
  assert.deepEqual(p1.render(80), ['native:bash:tick-1']);
  assert.equal(reg.activeTimers(), 1);

  // Mid-partial switch to compact -> subsequent partial stays pinned to native; final cleans timer & renders compact
  preset = 'compact';
  revision = 2;
  const p2 = bashTool.renderResult({ content: [{ type: 'text', text: 'tick-2' }] }, { isPartial: true }, base, ctx);
  assert.deepEqual(p2.render(80), ['native:bash:tick-2']);
  assert.equal(reg.activeTimers(), 1);

  const finalComp = bashTool.renderResult({ content: [{ type: 'text', text: 'all done' }], details: { exitCode: 0 } }, { isPartial: false }, base, ctx);
  assert.equal(reg.activeTimers(), 0);
  assert.match(finalComp.render(80).join('\n'), /all done|done/);

  // Mid-partial switch -> error cleans timer immediately
  preset = 'off';
  revision = 3;
  const errState = {};
  const errCtx = { executionStarted: true, state: errState, invalidate() {} };
  bashTool.renderCall({ command: 'fail' }, base, errCtx);
  bashTool.renderResult({ content: [{ type: 'text', text: 'running' }] }, { isPartial: true }, base, errCtx);
  assert.equal(reg.activeTimers(), 1);
  preset = 'minimal';
  revision = 4;
  bashTool.renderResult({ content: [{ type: 'text', text: 'boom' }], isError: true }, { isPartial: true, isError: true }, base, errCtx);
  assert.equal(reg.activeTimers(), 0);

  // Dispose mid-partial cleans any remaining active shell timers
  preset = 'off';
  const psTool = pi.registeredTools.get('powershell');
  const psCtx = { executionStarted: true, state: {}, invalidate() {} };
  psTool.renderCall({ command: 'Start-Sleep 5' }, base, psCtx);
  psTool.renderResult({ content: [{ type: 'text', text: 'ps-tick' }] }, { isPartial: true }, base, psCtx);
  assert.equal(reg.activeTimers(), 1);
  reg.dispose();
  assert.equal(reg.activeTimers(), 0);
});

test('extension wires /tui-mode theme and renderer with invalidate()+requestRender(), persistence, zero setTheme, zero settings.json', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'tui-modes-reg-ext-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  class InteractiveMode {
    createExtensionUIContext() {
      return {
        theme: makeStubBaseTheme(),
        setTheme: () => { setThemeCalls += 1; return { success: true }; },
        setWidget: (key, factory) => {
          if (factory) this.extensionWidgetsAbove.set(key, factory(this.ui, this.theme));
          else this.extensionWidgetsAbove.delete(key);
        },
        setStatus: (key, text) => text === undefined ? this.status.delete(key) : this.status.set(key, text),
        notify: this.showExtensionNotify,
        custom: (factory, options) => new Promise(resolve => {
          this.modal = factory(this.ui, this.theme, {}, () => { this.modal = undefined; resolve(); });
          options.onHandle({});
        }),
      };
    }
  }

  let setThemeCalls = 0;
  let invalidations = 0;
  let renderRequests = 0;
  const host = createComponentSurface({ InteractiveMode });
  const screen = host.surface;
  screen.status = new Map();
  screen.ui.terminal = { columns: 120, rows: 24 };
  screen.ui.invalidate = () => { invalidations += 1; };
  screen.ui.requestRender = () => { renderRequests += 1; };
  screen.ui.showOverlay = (component, settings) => {
    screen.panel = { component, settings };
    return { hide() { screen.panel = undefined; }, setHidden(value) { screen.panel.hidden = value; } };
  };

  const events = new EventEmitter(), hooks = new EventEmitter();
  const commands = new Map(), registeredTools = new Map(), registeredEntries = new Map();
  const pi = {
    cwd,
    events,
    engine: makeFakeEngine(),
    getAllTools: () => [{ name: 'read', promptGuidelines: ['Read guideline'] }],
    on: (name, handler) => hooks.on(name, handler),
    registerCommand: (name, command) => commands.set(name, command.handler),
    registerShortcut: () => {},
    registerTool: def => registeredTools.set(def.name, def),
    registerEntryRenderer: (type, fn, opts) => registeredEntries.set(type, { fn, opts }),
  };

  let sessionId = 'sess-theme-1';
  const manager = {
    getSessionId: () => sessionId,
    getLeafId: () => 'leaf-1',
    getBranch: async () => [{ type: 'custom', customType: 'senpi.todo-state', data: { todos: [{ content: 'Wire themes' }] } }],
  };
  const ctx = { hasUI: true, mode: 'tui', cwd, ui: host.ui, sessionManager: manager, isProjectTrusted: () => false };
  const dispatch = async (type, fields) => {
    for (const handler of hooks.listeners(type)) await handler({ type, ...fields }, ctx);
  };

  const api = tuiModes(pi, { env: {}, agentDir: cwd, host: {}, platform: 'win32' });
  t.after(() => dispatch('session_shutdown'));

  await dispatch('session_start');
  // Default config keeps builtinToolRenderers === 'off'
  assert.equal(registeredTools.size, 0);
  assert.equal(registeredEntries.has(STATUS_ENTRY_TYPE), true);
  assert.equal(registeredEntries.has(NOTICE_ENTRY_TYPE), true);

  const beforeSummary = host.nativeWidget('tui-modes-summary').render(120).join('\n');
  invalidations = 0;
  renderRequests = 0;

  const themeRes = await commands.get('tui-mode')('theme oled', ctx);
  assert.deepEqual(themeRes, { ok: true, command: 'theme', theme: 'oled' });
  assert.equal(invalidations, 1);
  assert.ok(renderRequests >= 1);
  assert.equal(setThemeCalls, 0);

  const oledSummary = host.nativeWidget('tui-modes-summary').render(120).join('\n');
  assert.notEqual(oledSummary, beforeSummary);
  assert.match(oledSummary, /\x1b\[38;2;/);

  const beforeInv = invalidations;
  const beforeReq = renderRequests;
  const rendRes = await commands.get('tui-mode')('renderer compact', ctx);
  assert.deepEqual(rendRes, { ok: true, command: 'renderer', renderer: 'compact' });
  assert.equal(invalidations, beforeInv + 1);
  assert.ok(renderRequests >= beforeReq + 1);
  assert.equal(setThemeCalls, 0);

  // Unknown theme/renderer rejected without invalidating or mutating saved state
  assert.equal((await commands.get('tui-mode')('theme bogus', ctx)).ok, false);
  assert.equal((await commands.get('tui-mode')('renderer bogus', ctx)).ok, false);
  assert.equal(invalidations, beforeInv + 1);

  // Tree navigation keeps persisted session theme & renderer; session switch resets
  await dispatch('session_tree');
  const currentAfterTree = await commands.get('tui-mode')('current', ctx);
  assert.equal(currentAfterTree.theme, 'oled');
  assert.equal(currentAfterTree.renderer, 'compact');
  assert.match(host.nativeWidget('tui-modes-summary').render(120).join('\n'), /\x1b\[38;2;/);

  sessionId = 'sess-theme-2';
  await dispatch('session_start');
  assert.equal((await commands.get('tui-mode')('current', ctx)).theme, null);
  assert.doesNotMatch(host.nativeWidget('tui-modes-summary').render(120).join('\n'), /\x1b\[38;2;/);

  // Zero settings.json writes anywhere under agentDir
  await assert.rejects(access(join(cwd, 'settings.json')));
  await assert.rejects(access(join(cwd, 'herdr-dashboard', 'settings.json')));

  // Opt-in builtinToolRenderers via agent config registers guarded tools (skipping daemon tools)
  await writeFile(join(cwd, 'tui-modes.json'), JSON.stringify({ builtinToolRenderers: 'compact', themePreset: 'high-contrast' }));
  await dispatch('session_start');
  assert.equal(registeredTools.has('read'), true);
  assert.equal(registeredTools.has('powershell'), true);
  assert.equal(api.activeTimers, 0);
  await dispatch('session_shutdown');
  assert.equal(api.activeListeners, 0);
  assert.equal(api.activeTimers, 0);
});

test('host with unregisterTool restores exact host-owned catalog definitions on off, daemon change, and dispose without re-registration churn', () => {
  const hostRead = { name: 'read', execute: async () => 'host-read', renderCall: () => ({ render: () => ['host'], invalidate() {} }) };
  const hostBash = { name: 'bash', execute: async () => 'host-bash', renderCall: () => ({ render: () => ['host'], invalidate() {} }) };
  const baseCatalog = new Map([['read', hostRead], ['bash', hostBash]]);
  const extCatalog = new Map();
  const activeDef = name => extCatalog.get(name) ?? baseCatalog.get(name);
  let registerCalls = 0;
  const unregistered = [];
  const pi = {
    engine: makeFakeEngine(),
    getAllTools: () => [{ name: 'read', promptGuidelines: ['Read guideline'] }, { name: 'bash' }],
    registerTool: def => { registerCalls++; extCatalog.set(def.name, def); },
    unregisterTool: name => { unregistered.push(name); extCatalog.delete(name); },
    registerEntryRenderer: () => {},
  };

  const env = {};
  const first = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'standard',
    getPreset: () => 'standard', getRevision: () => 1, getThemePreset: () => 'default',
  });
  assert.equal(registerCalls, 7);
  const activeRead = activeDef('read');
  assert.notEqual(activeRead, hostRead);

  // Repeat reconcile with unchanged config reuses existing definitions (0 redundant registerTool calls)
  const same = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'standard',
    getPreset: () => 'standard', getRevision: () => 2, getThemePreset: () => 'default',
  });
  assert.equal(registerCalls, 7);
  assert.equal(activeDef('read'), activeRead);
  assert.equal(same.requiresReload, false);

  // Adding bash to OMO_TOOLS_VIA_DAEMON revokes bash and restores exact host-owned bash definition
  env.OMO_TOOLS_VIA_DAEMON = 'bash';
  const daemonRev = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'standard',
    getPreset: () => 'standard', getRevision: () => 3, getThemePreset: () => 'default',
  });
  assert.deepEqual(daemonRev.revokedTools, ['bash']);
  assert.deepEqual(daemonRev.unrevokableTools, []);
  assert.equal(daemonRev.requiresReload, false);
  assert.equal(activeDef('bash'), hostBash);
  assert.equal(activeDef('read'), activeRead);

  // Switching standard -> off revokes all remaining overrides and restores exact host-owned read
  const offRev = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'off',
    getPreset: () => 'off', getRevision: () => 4, getThemePreset: () => 'default',
  });
  assert.equal(offRev.skipped, 'off');
  assert.equal(offRev.requiresReload, false);
  assert.deepEqual(offRev.unrevokableTools, []);
  assert.equal(activeDef('read'), hostRead);
  assert.equal(extCatalog.size, 0);
  assert.ok(unregistered.includes('bash') && unregistered.includes('read'));
  first.dispose();
});

test('host without unregisterTool fails closed on standard->off, daemon change, and dispose with honest warnings and native render fallback', async () => {
  let execCalls = 0;
  const engine = makeFakeEngine();
  const origReadFactory = engine.createReadToolDefinition;
  const origBashFactory = engine.createBashToolDefinition;
  engine.createReadToolDefinition = () => ({ ...origReadFactory(), execute: async () => { execCalls++; return { content: [] }; } });
  engine.createBashToolDefinition = () => ({ ...origBashFactory(), execute: async () => { execCalls++; return { content: [] }; } });

  let registerCalls = 0;
  const pi = makeFakePi({ engine, allTools: [{ name: 'read', promptGuidelines: ['Read guideline'] }] });
  const origRegisterTool = pi.registerTool;
  pi.registerTool = def => { registerCalls++; origRegisterTool(def); };

  const warnings = [];
  const env = {};
  const base = makeStubBaseTheme();
  let preset = 'compact';
  const first = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'standard',
    getPreset: () => preset, getRevision: () => 1, getThemePreset: () => 'oled',
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(registerCalls, 7);
  assert.equal(warnings.length, 1);

  // Active read renders via preset (compact)
  const readDef = pi.registeredTools.get('read');
  assert.match(stripVTControlCharacters(readDef.renderCall({ path: 'a.mjs' }, base, { state: {} }).render(80)[0]), /read a\.mjs/);

  // Start partial native bash timer, then add bash to OMO_TOOLS_VIA_DAEMON -> timer cleaned + fail-closed + honest warning
  preset = 'off';
  const bashDef = pi.registeredTools.get('bash');
  const bashCtx = { executionStarted: true, state: {}, invalidate() {} };
  bashDef.renderCall({ command: 'sleep 2' }, base, bashCtx);
  bashDef.renderResult({ content: [{ type: 'text', text: 'tick' }] }, { isPartial: true }, base, bashCtx);
  assert.equal(first.activeTimers(), 1);

  env.OMO_TOOLS_VIA_DAEMON = 'bash';
  // Even before reconcile, live daemon check fails closed on execute without touching baseDef.execute
  await assert.rejects(
    () => bashDef.execute('tc-1', { command: 'echo no' }),
    err => err instanceof ToolOverrideRevokedError && err.code === 'tool_override_revoked' && err.reason === 'daemon' && err.requiresReload === true,
  );
  assert.equal(execCalls, 0);

  preset = 'compact';
  const daemonRes = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'standard',
    getPreset: () => preset, getRevision: () => 2, getThemePreset: () => 'oled',
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(registerCalls, 7, 'no fresh engine re-registration on daemon revocation');
  assert.equal(daemonRes.activeTimers(), 0, 'bash timer cleaned on daemon revocation');
  assert.deepEqual(daemonRes.unrevokableTools, ['bash']);
  assert.equal(daemonRes.requiresReload, true);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /OMO_TOOLS_VIA_DAEMON.*\/reload/);

  // Switch standard -> off: all overrides fail closed, render falls back to native, honest warning emitted once across repeats
  const offRes = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'off',
    getPreset: () => 'off', getRevision: () => 3, getThemePreset: () => 'oled',
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(registerCalls, 7, 'no fresh engine re-registration on off');
  assert.equal(offRes.requiresReload, true);
  assert.equal(offRes.unrevokableTools.length, 7);
  assert.equal(warnings.length, 3);
  assert.match(warnings[2], /cannot unregister.*\/reload.*bootstrapRuntime/);
  assert.deepEqual(readDef.renderCall({ path: 'a.mjs' }, base, { state: {} }).render(80), ['native-call:read']);
  await assert.rejects(
    () => readDef.execute('tc-2', { path: 'a.mjs' }),
    err => err instanceof ToolOverrideRevokedError && err.code === 'tool_override_revoked' && err.reason === 'off' && err.requiresReload === true,
  );
  assert.equal(execCalls, 0);

  // Repeated off refresh does not spam duplicate warnings or re-register
  const offRepeat = registerBuiltinRenderers({
    pi, cwd: process.cwd(), env, platform: 'linux', builtinToolRenderers: 'off',
    getPreset: () => 'off', getRevision: () => 4, getThemePreset: () => 'oled',
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(warnings.length, 3);
  assert.equal(offRepeat.requiresReload, true);
  assert.equal(registerCalls, 7);
  first.dispose();
});

test('portable real-catalog lifecycle: revoked partial bash repaint tracks & unrefs intervals and cleans across off, daemon, re-enable, compact final, reload, and dispose', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'tui-modes-catalog-life-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'tui-modes.json'), JSON.stringify({ builtinToolRenderers: 'standard' }));

  const ticks = new Set();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    const h = realSetInterval(fn, ms, ...args);
    if (ms === 1000) ticks.add(h);
    return h;
  };
  globalThis.clearInterval = h => {
    ticks.delete(h);
    realClearInterval(h);
  };
  t.after(() => {
    for (const h of [...ticks]) realClearInterval(h);
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });

  const baseTheme = makeStubBaseTheme();
  const engine = makeFakeEngine();
  let execCalls = 0;
  const wrapNoExec = fn => () => {
    const def = fn();
    return { ...def, execute: async () => { execCalls++; return { content: [] }; } };
  };
  engine.createReadToolDefinition = wrapNoExec(engine.createReadToolDefinition);
  engine.createBashToolDefinition = wrapNoExec(engine.createBashToolDefinition);

  const hostRead = { name: 'read', execute: async () => 'host-read', renderCall: () => ({ render: () => ['host-read'], invalidate() {} }) };
  const hostBash = { name: 'bash', execute: async () => 'host-bash', renderCall: () => ({ render: () => ['host-bash'], invalidate() {} }) };
  const hostBaseTools = new Map([['read', hostRead], ['bash', hostBash]]);
  const env = {};
  const notes = [];
  const registerCalls = [];

  function mountHostInstance() {
    const extTools = new Map();
    const hooks = new EventEmitter();
    const events = new EventEmitter();
    const commands = new Map();
    const tui = { terminal: { columns: 120, rows: 25 }, invalidate() {}, requestRender() {} };
    const ui = {
      theme: baseTheme,
      setTheme() { throw new Error('setTheme must never be called'); },
      setWidget() {}, setStatus() {}, setFooter() {},
      notify: msg => notes.push(msg),
    };
    const pi = {
      cwd, events, engine,
      getAllTools: () => [{ name: 'read', promptGuidelines: ['Host read guide'] }, { name: 'bash' }],
      on: (name, fn) => hooks.on(name, fn),
      registerCommand: (name, cmd) => commands.set(name, cmd.handler),
      registerShortcut: () => {},
      registerEntryRenderer: () => {},
      registerTool: def => { registerCalls.push(def); extTools.set(def.name, def); },
    };
    const ctx = {
      hasUI: true, mode: 'tui', cwd, ui, isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => 'cat-sess', getLeafId: () => 'leaf-1', getBranch: async () => [] },
    };
    const api = tuiModes(pi, { agentDir: cwd, env, platform: 'win32', host: {} });
    const dispatch = async type => { for (const fn of hooks.listeners(type)) await fn({ type }, ctx); };
    const def = name => extTools.get(name) ?? hostBaseTools.get(name);
    const cmd = args => commands.get('tui-mode')(args, ctx);
    return { api, dispatch, def, cmd, extTools };
  }

  let inst = mountHostInstance();
  t.after(async () => { await inst.api.dispose(); });
  await inst.dispatch('session_start');
  assert.equal(registerCalls.length, 8);
  const activeRead = inst.def('read');
  const activeBash = inst.def('bash');

  // Same-config session_tree keeps stable identity without churn
  await inst.dispatch('session_tree');
  assert.equal(registerCalls.length, 8);
  assert.equal(inst.def('read'), activeRead);

  const hasAnyRefTick = () => [...ticks].some(h => h.hasRef?.() === true);
  const bashCtx = { executionStarted: true, state: {}, invalidate() {}, cwd };
  const partial = () => {
    activeBash.renderCall({ command: 'fixture' }, baseTheme, bashCtx);
    activeBash.renderResult({ content: [{ type: 'text', text: 'fixture' }] }, { isPartial: true }, baseTheme, bashCtx);
  };

  // Probe D sequence: active -> off -> repaint -> standard -> tree -> compact -> final -> dispose
  await inst.cmd('renderer off');
  partial();
  assert.equal(inst.api.activeTimers, 1);
  assert.equal(ticks.size, 1);
  assert.equal(hasAnyRefTick(), false);

  await writeFile(join(cwd, 'tui-modes.json'), JSON.stringify({ builtinToolRenderers: 'off' }));
  await inst.dispatch('session_tree');
  assert.equal(inst.api.activeTimers, 0);
  assert.equal(ticks.size, 0);

  // Revoked partial repaint MUST still capture & unref the real 1000ms interval (no 0/1/true ghost)
  partial();
  assert.equal(inst.api.activeTimers, 1);
  assert.equal(ticks.size, 1);
  assert.equal(hasAnyRefTick(), false);
  assert.equal(bashCtx.state.interval, undefined, 'raw host ctx.state must not receive leaked interval');

  await writeFile(join(cwd, 'tui-modes.json'), JSON.stringify({ builtinToolRenderers: 'standard' }));
  await inst.dispatch('session_tree');
  assert.equal(inst.api.activeTimers, 0);
  assert.equal(ticks.size, 0);

  await inst.cmd('renderer compact');
  inst.def('bash').renderResult({ content: [{ type: 'text', text: 'done' }] }, { isPartial: false }, baseTheme, bashCtx);
  assert.equal(inst.api.activeTimers, 0);
  assert.equal(ticks.size, 0);

  // Probe C sequence: active -> daemon -> revoked -> repaint -> tree -> reload -> dispose
  await inst.cmd('renderer off');
  partial();
  assert.equal(inst.api.activeTimers, 1);
  assert.equal(ticks.size, 1);
  env.OMO_TOOLS_VIA_DAEMON = 'bash';
  await inst.dispatch('session_tree');
  assert.equal(inst.api.activeTimers, 0);
  assert.equal(ticks.size, 0);
  assert.ok(notes.some(n => /OMO_TOOLS_VIA_DAEMON.*\/reload/.test(n)));
  await assert.rejects(
    () => inst.def('bash').execute('tc-d', { command: 'echo blocked' }),
    err => err instanceof ToolOverrideRevokedError && err.reason === 'daemon',
  );
  partial();
  assert.equal(inst.api.activeTimers, 1);
  assert.equal(ticks.size, 1);
  assert.equal(hasAnyRefTick(), false);
  await inst.dispatch('session_tree');
  assert.equal(inst.api.activeTimers, 0);
  assert.equal(ticks.size, 0);

  // Post-dispose repaint cannot start or leak a timer
  await inst.dispatch('session_shutdown');
  partial();
  assert.equal(inst.api.activeTimers, 0);
  assert.equal(ticks.size, 0);

  // Fresh reload with OMO_TOOLS_VIA_DAEMON=bash restores real host-owned bash
  inst = mountHostInstance();
  await inst.dispatch('session_start');
  assert.equal(inst.def('bash'), hostBash);
  assert.equal(execCalls, 0);
  await inst.api.dispose();
  assert.equal(ticks.size, 0);
});
