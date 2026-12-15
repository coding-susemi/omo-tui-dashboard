import { createRendererDispatch } from './renderers.mjs';
import { createTextComponent, fitWidth } from './renderer-format.mjs';
import {
  NOTICE_ENTRY_TYPE, STATUS_ENTRY_TYPE, isSameStatusEntry, registerOwnedEntryRenderers, resolveModFor,
} from './entry-renderers.mjs';
import { createShellTimerGuard } from './shell-timer-guard.mjs';
import { createLocalTheme } from './theme-presets.mjs';

export { NOTICE_ENTRY_TYPE, STATUS_ENTRY_TYPE, isSameStatusEntry };

export const BOUNDARY_WARNING =
  'tui-modes: builtinToolRenderers is opt-in; create*ToolDefinition(cwd) lacks bootstrapRuntime/ToolMachine policies, and hosts without unregisterTool need /reload to revoke. OMO_TOOLS_VIA_DAEMON skipped.';

export class ToolOverrideRevokedError extends Error {
  constructor(toolName, reason) {
    const why = reason === 'daemon'
      ? `OMO_TOOLS_VIA_DAEMON now routes "${toolName}" to the daemon`
      : `builtinToolRenderers override was revoked (${reason})`;
    super(`tui-modes: refused to execute stale "${toolName}" override because ${why} and the host ExtensionAPI cannot unregister tool overrides without /reload.`);
    this.name = 'ToolOverrideRevokedError';
    this.code = 'tool_override_revoked';
    this.toolName = toolName;
    this.reason = reason;
    this.requiresReload = true;
  }
}

const BASE_TOOLS = Object.freeze(['read', 'bash', 'edit', 'write', 'find', 'grep', 'ls']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const EVAL_EXPOSURE_TOOLS = new Set(['bash', 'grep', 'powershell']);
const ENGINE_FACTORIES = Object.freeze({
  read: ['createReadToolDefinition', 'createReadTool'],
  bash: ['createBashToolDefinition', 'createBashTool'],
  edit: ['createEditToolDefinition', 'createEditTool'],
  write: ['createWriteToolDefinition', 'createWriteTool'],
  find: ['createFindToolDefinition', 'createFindTool'],
  grep: ['createGrepToolDefinition', 'createGrepTool'],
  ls: ['createLsToolDefinition', 'createLsTool'],
  powershell: ['createPowerShellToolDefinition', 'createPowerShellTool'],
});
const hostStates = new WeakMap();

export function parseDaemonTools(env = process.env) {
  const raw = env?.OMO_TOOLS_VIA_DAEMON;
  if (typeof raw !== 'string' || raw.trim() === '') return new Set();
  return new Set(raw.split(',').map(name => name.trim().toLowerCase()).filter(Boolean));
}

const isDaemonTool = (toolName, env) => {
  const set = parseDaemonTools(env);
  return set.has('*') || set.has('all') || set.has(toolName);
};

function getHostState(pi) {
  if (!pi || typeof pi !== 'object') return null;
  let state = hostStates.get(pi);
  if (!state) hostStates.set(pi, state = { warnedBoundary: false, disposed: false, registeredTools: new Map(), callbacks: {}, lastRevocationKey: null });
  return state;
}

function collectExistingTools(pi) {
  const map = new Map();
  if (typeof pi?.getAllTools !== 'function') return map;
  try {
    const list = pi.getAllTools();
    if (Array.isArray(list)) for (const tool of list) if (typeof tool?.name === 'string') map.set(tool.name, tool);
  } catch { return map; }
  return map;
}

function createEngineTool(engine, toolName, cwd) {
  for (const factoryName of ENGINE_FACTORIES[toolName] ?? []) {
    if (typeof engine?.[factoryName] === 'function') return engine[factoryName](cwd);
  }
  return null;
}

function revocationWarning(reason, sorted) {
  const list = sorted.join(', ');
  return reason === 'daemon'
    ? `tui-modes: OMO_TOOLS_VIA_DAEMON added (${list}); host cannot unregister overrides. Stale executors fail-closed; run /reload for daemon routing.`
    : `tui-modes: builtinToolRenderers="${reason}"; host cannot unregister (${list}). Stale executors fail-closed; run /reload to restore bootstrapRuntime tools.`;
}

function revokeManagedTools({ pi, hostState, names, reason, warnings, onWarning }) {
  const canUnregister = typeof pi?.unregisterTool === 'function';
  const revoked = [], unrevokable = [];
  for (const toolName of names) {
    const record = hostState.registeredTools.get(toolName);
    if (!record) continue;
    record.guard?.clearAll();
    revoked.push(toolName);
    if (canUnregister) { pi.unregisterTool(toolName); hostState.registeredTools.delete(toolName); }
    else { record.revokedReason = reason; unrevokable.push(toolName); }
  }
  if (unrevokable.length > 0) {
    const sorted = [...unrevokable].sort();
    const key = `${reason}:${sorted.join(',')}`;
    if (hostState.lastRevocationKey !== key) {
      hostState.lastRevocationKey = key;
      const message = revocationWarning(reason, sorted);
      warnings.push(message);
      onWarning?.(message);
    }
  }
  return { revoked, unrevokable };
}

function buildToolRecord({ toolName, baseDef, existing, hostState, cwd, TextCtor }) {
  const originalRenderCall = typeof baseDef.renderCall === 'function' ? baseDef.renderCall : undefined;
  const originalRenderResult = typeof baseDef.renderResult === 'function' ? baseDef.renderResult : undefined;
  const activeTimers = new Set();
  const record = { toolName, baseDef, activeTimers, guard: null, revokedReason: null };
  const getLocalTheme = hostTheme => createLocalTheme(hostTheme, hostState.callbacks.getThemePreset?.());
  const isRevoked = () => record.revokedReason !== null || isDaemonTool(toolName, hostState.callbacks.getEnv?.());
  const dispatchOpts = {
    toolName, TextCtor,
    getPreset: () => hostState.callbacks.getPreset?.(),
    getRevision: () => hostState.callbacks.getRevision?.(),
    getModRenderer: query => resolveModFor(hostState.callbacks.getModRenderers, query),
    onError: info => hostState.callbacks.onError?.(info),
  };

  let activeCall, activeResult;
  if (SHELL_TOOLS.has(toolName)) {
    let guard;
    const dispatch = createRendererDispatch({
      ...dispatchOpts,
      originalRenderCall: originalRenderCall ? (a, t, c) => guard.trackedOriginalCall(a, t, c) : undefined,
      originalRenderResult: originalRenderResult ? (r, o, t, c) => guard.trackedOriginalResult(r, o, t, c) : undefined,
    });
    record.guard = guard = createShellTimerGuard({
      dispatch, originalRenderCall, originalRenderResult, getLocalTheme, activeTimers, cwd, toolName, TextCtor,
    });
    ({ renderCall: activeCall, renderResult: activeResult } = guard);
  } else {
    const dispatch = createRendererDispatch({ ...dispatchOpts, originalRenderCall, originalRenderResult });
    activeCall = (args, theme, ctx) => dispatch.renderCall(args, getLocalTheme(theme), ctx);
    activeResult = (res, opts, theme, ctx) => dispatch.renderResult(res, opts, getLocalTheme(theme), ctx);
  }

  const safeNative = (fn, fallbackText, argsList) => {
    if (typeof fn === 'function') {
      try {
        const comp = fn(...argsList);
        if (comp && typeof comp.render === 'function' && typeof comp.invalidate === 'function') return comp;
      } catch { /* fall through to sanitized text */ }
    }
    return createTextComponent(fitWidth(fallbackText, 80), { TextCtor });
  };
  const renderCall = (args, theme, ctx) => {
    if (!isRevoked()) return activeCall(args, theme, ctx);
    if (record.guard) return record.guard.renderNativeCall(args, theme, ctx);
    const nativeCtx = ctx && typeof ctx === 'object' ? (ctx.cwd ? ctx : { ...ctx, cwd }) : { cwd };
    return safeNative(originalRenderCall, toolName, [args, theme, nativeCtx]);
  };
  const renderResult = (res, opts, theme, ctx) => {
    if (!isRevoked()) return activeResult(res, opts, theme, ctx);
    if (record.guard) {
      return record.guard.renderNativeResult(res, opts, theme, ctx, { disposed: hostState.disposed });
    }
    const nativeCtx = ctx && typeof ctx === 'object' ? (ctx.cwd ? ctx : { ...ctx, cwd }) : { cwd };
    return safeNative(originalRenderResult, `${toolName}: revoked`, [res, opts, theme, nativeCtx]);
  };
  const execute = async (toolCallId, params, signal, onUpdate, ctx) => {
    if (isDaemonTool(toolName, hostState.callbacks.getEnv?.())) throw new ToolOverrideRevokedError(toolName, 'daemon');
    if (record.revokedReason !== null) throw new ToolOverrideRevokedError(toolName, record.revokedReason);
    return baseDef.execute(toolCallId, params, signal, onUpdate, ctx);
  };

  const promptGuidelines = Array.isArray(existing?.promptGuidelines) && existing.promptGuidelines.length > 0
    ? [...existing.promptGuidelines]
    : (Array.isArray(baseDef.promptGuidelines) ? [...baseDef.promptGuidelines] : undefined);
  const promptSnippet = existing?.promptSnippet ?? baseDef.promptSnippet;
  const exposure = baseDef.exposure ?? existing?.exposure ?? (EVAL_EXPOSURE_TOOLS.has(toolName) ? 'eval' : undefined);
  const renderShell = baseDef.renderShell ?? existing?.renderShell;

  record.definition = {
    ...baseDef, name: toolName, execute, parameters: baseDef.parameters, renderCall, renderResult,
    ...(promptSnippet !== undefined ? { promptSnippet } : {}),
    ...(promptGuidelines !== undefined ? { promptGuidelines } : {}),
    ...(exposure !== undefined ? { exposure } : {}),
    ...(renderShell !== undefined ? { renderShell } : {}),
  };
  return record;
}

export function registerBuiltinRenderers({
  pi, cwd = process.cwd(), env = process.env, platform = process.platform,
  builtinToolRenderers, getPreset, getRevision, getThemePreset, getModRenderers,
  onError, onWarning, TextCtor, includeEntries = true,
} = {}) {
  const warnings = [], tools = [], skippedTools = {};
  const hostState = getHostState(pi);
  const entries = includeEntries
    ? registerOwnedEntryRenderers({ pi, getPreset, getRevision, getThemePreset, getModRenderers, onError, TextCtor })
    : [];
  if (hostState) {
    hostState.disposed = false;
    hostState.callbacks = { getPreset, getRevision, getThemePreset, getModRenderers, getEnv: () => env, onError };
  }

  const activeTimers = () => {
    let total = 0;
    if (hostState) for (const record of hostState.registeredTools.values()) total += record.activeTimers.size;
    return total;
  };
  const dispose = () => {
    if (!hostState) return;
    hostState.disposed = true;
    const canUnregister = typeof pi?.unregisterTool === 'function';
    for (const [toolName, record] of [...hostState.registeredTools.entries()]) {
      record.guard?.clearAll();
      if (canUnregister) { pi.unregisterTool(toolName); hostState.registeredTools.delete(toolName); }
      else if (record.revokedReason === null) record.revokedReason = 'disposed';
    }
  };
  const resultOf = (skipped, revokedTools = [], unrevokableTools = []) => ({
    entries, tools, skipped, skippedTools, warnings, revokedTools, unrevokableTools,
    requiresReload: unrevokableTools.length > 0, activeTimers, dispose,
  });

  const mode = builtinToolRenderers !== undefined ? builtinToolRenderers : (typeof getPreset === 'function' ? getPreset() : 'off') ?? 'off';
  if (mode === 'off') {
    if (hostState && hostState.registeredTools.size > 0) {
      const { revoked, unrevokable } = revokeManagedTools({ pi, hostState, names: [...hostState.registeredTools.keys()], reason: 'off', warnings, onWarning });
      return resultOf('off', revoked, unrevokable);
    }
    return resultOf('off');
  }
  if (!pi?.engine) return resultOf('no-engine');
  if (typeof pi.registerTool !== 'function') return resultOf('no-register-tool');

  if (hostState && !hostState.warnedBoundary) {
    hostState.warnedBoundary = true;
    warnings.push(BOUNDARY_WARNING);
    onWarning?.(BOUNDARY_WARNING);
  }

  const existingTools = collectExistingTools(pi);
  const daemonTools = parseDaemonTools(env);
  const targetTools = platform === 'win32' || existingTools.has('powershell') ? [...BASE_TOOLS, 'powershell'] : [...BASE_TOOLS];
  const toRevokeDaemon = [];

  for (const toolName of targetTools) {
    if (daemonTools.has('*') || daemonTools.has('all') || daemonTools.has(toolName)) {
      skippedTools[toolName] = 'daemon';
      if (hostState?.registeredTools.has(toolName)) toRevokeDaemon.push(toolName);
      continue;
    }
    const existingRecord = hostState?.registeredTools.get(toolName);
    if (existingRecord) { existingRecord.revokedReason = null; tools.push(toolName); continue; }
    const baseDef = createEngineTool(pi.engine, toolName, cwd);
    if (!baseDef) { skippedTools[toolName] = 'no-factory'; continue; }
    if (typeof baseDef.execute !== 'function') { skippedTools[toolName] = 'no-execute'; continue; }
    const record = buildToolRecord({ toolName, baseDef, existing: existingTools.get(toolName), hostState, cwd, TextCtor });
    pi.registerTool(record.definition);
    hostState?.registeredTools.set(toolName, record);
    tools.push(toolName);
  }

  if (hostState && toRevokeDaemon.length > 0) {
    const { revoked, unrevokable } = revokeManagedTools({ pi, hostState, names: toRevokeDaemon, reason: 'daemon', warnings, onWarning });
    return resultOf(null, revoked, unrevokable);
  }
  if (hostState) hostState.lastRevocationKey = null;
  return resultOf(null);
}
