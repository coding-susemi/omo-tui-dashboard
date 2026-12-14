import {
  BUILTIN_TOOL_NAMES,
  PARTIAL_VERBS,
  TOOL_RENDER_PRESETS,
  createTextComponent,
  fitWidth,
  isComponent,
  isKnownPreset,
  renderBuiltinCall,
  renderBuiltinResult,
  sanitizeRenderText,
  sanitizeSingleLine,
  summarizeSafeData,
  visibleWidth,
  wrapWidth,
} from './renderer-format.mjs';

export {
  BUILTIN_TOOL_NAMES,
  TOOL_RENDER_PRESETS,
  createTextComponent,
  fitWidth,
  isComponent,
  renderBuiltinCall,
  renderBuiltinResult,
  sanitizeRenderText,
  visibleWidth,
  wrapWidth,
};

const BUILTIN_TOOL_SET = new Set(BUILTIN_TOOL_NAMES);
const errorMessage = error => (error instanceof Error ? sanitizeSingleLine(error.message || error.name) : sanitizeSingleLine(error));

function createDispatchCore({ getPreset, getRevision, onError, TextCtor } = {}) {
  const stateBuckets = new WeakMap();
  const componentMeta = new WeakMap();
  const quarantined = new Map();
  const warnedErrors = new Set();
  const warningList = [];

  function reportWarning({ sourceId, revision, slot, error }) {
    const key = `${sourceId}@${revision}:${slot}`;
    if (warnedErrors.has(key)) return false;
    warnedErrors.add(key);
    const message = `renderer "${sourceId}" failed on ${slot} (rev ${revision}): ${errorMessage(error)}`;
    warningList.push(message);
    if (typeof onError === 'function') {
      try { onError({ modId: sourceId, revision, slot, error, message }); } catch (sinkError) {
        warningList.push(`onError sink failed: ${errorMessage(sinkError)}`);
      }
    }
    return true;
  }

  function quarantine({ modId, revision, slot, error }) {
    const key = `${modId}@${revision}`;
    if (quarantined.has(key)) return false;
    quarantined.set(key, errorMessage(error));
    reportWarning({ sourceId: modId, revision, slot, error });
    return true;
  }

  const readPreset = () => {
    try { return getPreset?.() ?? 'standard'; } catch (error) { reportWarning({ sourceId: 'preset', revision: 0, slot: 'getPreset', error }); return 'standard'; }
  };
  const readRevision = () => {
    try { return getRevision?.() ?? 0; } catch (error) { reportWarning({ sourceId: 'revision', revision: 0, slot: 'getRevision', error }); return 0; }
  };

  function isolatedState(rawContext, ownerKey) {
    const anchor = rawContext?.state !== null && typeof rawContext?.state === 'object'
      ? rawContext.state
      : (rawContext !== null && typeof rawContext === 'object' ? rawContext : null);
    if (anchor === null) return {};
    let lanes = stateBuckets.get(anchor);
    if (!lanes) { lanes = new Map(); stateBuckets.set(anchor, lanes); }
    let lane = lanes.get(ownerKey);
    if (!lane) { lane = {}; lanes.set(ownerKey, lane); }
    return lane;
  }

  function buildContext({ rawContext, slot, rendererKey, revision, callback }) {
    const prev = rawContext?.lastComponent;
    const meta = isComponent(prev) ? componentMeta.get(prev) : undefined;
    const reusable = meta
      && meta.slot === slot
      && meta.rendererKey === rendererKey
      && meta.revision === revision
      && meta.callback === callback
      ? meta.innerComponent
      : undefined;
    const base = rawContext !== null && typeof rawContext === 'object' ? rawContext : {};
    return { ...base, state: isolatedState(rawContext, rendererKey), lastComponent: reusable };
  }

  function tagComponent(component, meta) {
    componentMeta.set(component, { ...meta, innerComponent: meta.innerComponent ?? component });
    return component;
  }

  function wrapModComponent(rawComponent, { modId, revision, slot, rendererKey, callback, fallbackComponent }) {
    const proxy = {
      render(width) {
        if (quarantined.has(`${modId}@${revision}`)) return fallbackComponent().render(width);
        try {
          const lines = rawComponent.render(width);
          if (!Array.isArray(lines) || !lines.every(line => typeof line === 'string')) throw new TypeError('Component.render(width) must return string[].');
          return lines;
        } catch (error) {
          quarantine({ modId, revision, slot: `${slot}.render`, error });
          return fallbackComponent().render(width);
        }
      },
      invalidate() {
        if (quarantined.has(`${modId}@${revision}`)) return;
        try { rawComponent.invalidate(); } catch (error) { quarantine({ modId, revision, slot: `${slot}.invalidate`, error }); }
      },
    };
    return tagComponent(proxy, { slot, rendererKey, revision, callback, innerComponent: rawComponent });
  }

  function resolveMod(getModRenderer, query) {
    if (typeof getModRenderer !== 'function') return null;
    try { return getModRenderer(query); } catch (error) { reportWarning({ sourceId: 'mod-lookup', revision: query.revision, slot: query.slot, error }); return null; }
  }

  function tryMod({ modEntry, slot, revision, rawContext, invoke, fallbackComponent }) {
    if (!modEntry) return null;
    const modId = sanitizeSingleLine(modEntry.modId ?? modEntry.id ?? (typeof modEntry === 'function' ? (modEntry.name || 'mod') : 'mod')) || 'mod';
    if (quarantined.has(`${modId}@${revision}`)) return null;
    const fn = typeof modEntry === 'function' ? modEntry : (slot === 'call' ? modEntry.renderCall : slot === 'result' ? modEntry.renderResult : modEntry.render);
    if (typeof fn !== 'function') return null;
    const rendererKey = `mod:${modId}`;
    const ctx = buildContext({ rawContext, slot, rendererKey, revision, callback: fn });
    try {
      const comp = invoke(fn, ctx);
      if (!isComponent(comp)) throw new TypeError('mod renderer must return a Component with render(width) and invalidate().');
      return wrapModComponent(comp, { modId, revision, slot, rendererKey, callback: fn, fallbackComponent });
    } catch (error) {
      quarantine({ modId, revision, slot, error });
      return null;
    }
  }

  function tryNative({ nativeFn, slot, revision, rawContext, invoke }) {
    if (typeof nativeFn !== 'function') return null;
    const rendererKey = 'native';
    const ctx = buildContext({ rawContext, slot, rendererKey, revision, callback: nativeFn });
    try {
      const comp = invoke(nativeFn, ctx);
      if (!isComponent(comp)) throw new TypeError('native renderer must return a Component with render(width) and invalidate().');
      return tagComponent(comp, { slot, rendererKey, revision, callback: nativeFn });
    } catch (error) {
      reportWarning({ sourceId: 'native', revision, slot, error });
      return null;
    }
  }

  return {
    readPreset, readRevision, buildContext, tagComponent, resolveMod, tryMod, tryNative,
    isQuarantined: (modId, revision = readRevision()) => quarantined.has(`${sanitizeSingleLine(modId)}@${revision}`),
    getWarnings: () => [...warningList],
  };
}

export function createRendererDispatch({
  toolName, getPreset, getRevision, originalRenderCall, originalRenderResult, getModRenderer, onError, TextCtor,
} = {}) {
  const core = createDispatchCore({ getPreset, getRevision, onError, TextCtor });

  function renderCall(args, theme, context) {
    const name = sanitizeSingleLine(toolName ?? context?.toolName ?? 'tool') || 'tool';
    const preset = core.readPreset();
    const revision = core.readRevision();
    const renderAfterMod = rawCtx => {
      if (isKnownPreset(preset) && BUILTIN_TOOL_SET.has(name)) {
        const rendererKey = `preset:${preset}`;
        const ctx = core.buildContext({ rawContext: rawCtx, slot: 'call', rendererKey, revision, callback: renderBuiltinCall });
        return core.tagComponent(renderBuiltinCall({ toolName: name, args, preset, theme, TextCtor, lastComponent: ctx.lastComponent }), { slot: 'call', rendererKey, revision, callback: renderBuiltinCall });
      }
      const fromNative = core.tryNative({ nativeFn: originalRenderCall, slot: 'call', revision, rawContext: rawCtx, invoke: (fn, ctx) => fn(args, theme, ctx) });
      if (fromNative !== null) return fromNative;
      const ctx = core.buildContext({ rawContext: rawCtx, slot: 'call', rendererKey: 'fallback', revision, callback: createTextComponent });
      return core.tagComponent(createTextComponent(fitWidth(name, 80), { TextCtor, lastComponent: ctx.lastComponent }), { slot: 'call', rendererKey: 'fallback', revision, callback: createTextComponent });
    };

    const modEntry = core.resolveMod(getModRenderer, { toolName: name, slot: 'call', preset, revision });
    const fromMod = core.tryMod({ modEntry, slot: 'call', revision, rawContext: context, invoke: (fn, ctx) => fn(args, theme, ctx), fallbackComponent: () => renderAfterMod(undefined) });
    return fromMod !== null ? fromMod : renderAfterMod(context);
  }

  function renderResult(result, options = {}, theme, context) {
    const name = sanitizeSingleLine(toolName ?? context?.toolName ?? 'tool') || 'tool';
    const preset = core.readPreset();
    const revision = core.readRevision();
    const mergedOptions = {
      expanded: options?.expanded === true || (options?.expanded === undefined && context?.expanded === true),
      isPartial: options?.isPartial === true || (options?.isPartial === undefined && context?.isPartial === true),
      isError: options?.isError === true || result?.isError === true || (options?.isError === undefined && context?.isError === true),
    };
    const fallbackText = () => {
      if (mergedOptions.isPartial) return PARTIAL_VERBS[name] ?? 'Running...';
      const blocks = Array.isArray(result?.content) ? result.content : [];
      const text = blocks.map(b => (b?.type === 'text' ? sanitizeRenderText(b.text) : b?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
      return text || `${name}: ${mergedOptions.isError ? 'error' : 'done'}`;
    };
    const renderAfterMod = rawCtx => {
      if (isKnownPreset(preset) && BUILTIN_TOOL_SET.has(name)) {
        const rendererKey = `preset:${preset}`;
        const ctx = core.buildContext({ rawContext: rawCtx, slot: 'result', rendererKey, revision, callback: renderBuiltinResult });
        return core.tagComponent(renderBuiltinResult({ toolName: name, result, options: mergedOptions, preset, theme, TextCtor, lastComponent: ctx.lastComponent }), { slot: 'result', rendererKey, revision, callback: renderBuiltinResult });
      }
      const fromNative = core.tryNative({ nativeFn: originalRenderResult, slot: 'result', revision, rawContext: rawCtx, invoke: (fn, ctx) => fn(result, mergedOptions, theme, ctx) });
      if (fromNative !== null) return fromNative;
      const ctx = core.buildContext({ rawContext: rawCtx, slot: 'result', rendererKey: 'fallback', revision, callback: createTextComponent });
      return core.tagComponent(createTextComponent(fallbackText(), { TextCtor, lastComponent: ctx.lastComponent }), { slot: 'result', rendererKey: 'fallback', revision, callback: createTextComponent });
    };

    const modEntry = core.resolveMod(getModRenderer, { toolName: name, slot: 'result', preset, revision });
    const fromMod = core.tryMod({ modEntry, slot: 'result', revision, rawContext: context, invoke: (fn, ctx) => fn(result, mergedOptions, theme, ctx), fallbackComponent: () => renderAfterMod(undefined) });
    return fromMod !== null ? fromMod : renderAfterMod(context);
  }

  return { renderCall, renderResult, isQuarantined: core.isQuarantined, getWarnings: core.getWarnings };
}

function createTextSlotDispatch({ slot, kind, customType, getPreset, getRevision, originalRender, getModRenderer, onError, TextCtor } = {}) {
  const core = createDispatchCore({ getPreset, getRevision, onError, TextCtor });

  function render(item, options = {}, theme, context) {
    const typeName = sanitizeSingleLine(customType ?? item?.customType ?? kind) || kind;
    const preset = core.readPreset();
    const revision = core.readRevision();
    const expanded = options?.expanded === true;
    const outputPad = Number.isInteger(options?.outputPad) && options.outputPad >= 0 ? options.outputPad : 0;
    const body = kind === 'message' ? sanitizeRenderText(item?.content ?? '') : summarizeSafeData(item?.data);
    const formatText = mode => {
      if (mode === 'minimal' && !expanded) return `[${typeName}]`;
      if (mode === 'compact' && !expanded) return `[${typeName}]${body ? ` ${fitWidth(body, 64)}` : ''}`;
      const extra = (expanded || mode === 'verbose') && item?.details ? `\n${summarizeSafeData(item.details)}` : '';
      return `[${typeName}]${body ? ` ${body}` : ''}${extra}`;
    };
    const renderAfterMod = rawCtx => {
      if (isKnownPreset(preset) && preset !== 'standard') {
        const rendererKey = `preset:${preset}`;
        const ctx = core.buildContext({ rawContext: rawCtx, slot, rendererKey, revision, callback: createTextComponent });
        return core.tagComponent(createTextComponent(formatText(preset), { TextCtor, paddingX: outputPad, lastComponent: ctx.lastComponent }), { slot, rendererKey, revision, callback: createTextComponent });
      }
      const fromNative = core.tryNative({ nativeFn: originalRender, slot, revision, rawContext: rawCtx, invoke: (fn, ctx) => fn(item, options, theme, ctx) });
      if (fromNative !== null) return fromNative;
      const rendererKey = isKnownPreset(preset) ? `preset:${preset}` : 'fallback';
      const ctx = core.buildContext({ rawContext: rawCtx, slot, rendererKey, revision, callback: createTextComponent });
      return core.tagComponent(createTextComponent(formatText('standard'), { TextCtor, paddingX: outputPad, lastComponent: ctx.lastComponent }), { slot, rendererKey, revision, callback: createTextComponent });
    };

    const modEntry = core.resolveMod(getModRenderer, { customType: typeName, slot, preset, revision });
    const fromMod = core.tryMod({ modEntry, slot, revision, rawContext: context, invoke: (fn, ctx) => fn(item, options, theme, ctx), fallbackComponent: () => renderAfterMod(undefined) });
    return fromMod !== null ? fromMod : renderAfterMod(context);
  }

  return { render, isQuarantined: core.isQuarantined, getWarnings: core.getWarnings };
}

export const createEntryRendererDispatch = options => createTextSlotDispatch({ ...options, slot: 'entry', kind: 'entry' });
export const createMessageRendererDispatch = options => createTextSlotDispatch({ ...options, slot: 'message', kind: 'message' });
