import { createTextComponent, fitWidth, isComponent } from './renderer-format.mjs';

function anchorOf(context) {
  if (context?.state !== null && typeof context?.state === 'object') return context.state;
  if (context !== null && typeof context === 'object') return context;
  return null;
}

export function clearTrackedTimer(record) {
  if (record.nativeState?.interval !== undefined) {
    clearInterval(record.nativeState.interval);
    record.nativeState.interval = undefined;
  }
  if (record.timer !== undefined) {
    clearInterval(record.timer);
    record.timer = undefined;
  }
  if (record.nativeState && record.nativeState.endedAt === undefined) {
    record.nativeState.endedAt = Date.now();
  }
}

export function createShellTimerGuard({
  dispatch,
  originalRenderCall,
  originalRenderResult,
  getLocalTheme,
  activeTimers,
  cwd,
  toolName = 'bash',
  TextCtor,
}) {
  const pinnedCalls = new WeakMap();
  const nativeStates = new WeakMap();
  let currentAnchor = null;

  function stateFor(anchor) {
    if (!anchor) return {};
    let state = nativeStates.get(anchor);
    if (!state) nativeStates.set(anchor, state = {});
    return state;
  }

  function unpin(record, anchor) {
    clearTrackedTimer(record);
    activeTimers.delete(record);
    if (anchor) pinnedCalls.delete(anchor);
  }

  function clearAll() {
    for (const record of [...activeTimers]) {
      unpin(record, record.anchor);
    }
  }

  function syncInterval(state, comp, anchor, options) {
    const interval = state?.interval;
    if (interval !== undefined && interval !== null) {
      interval.unref?.();
      const existing = anchor ? pinnedCalls.get(anchor) : undefined;
      if (existing) {
        if (existing.timer !== undefined && existing.timer !== interval) clearInterval(existing.timer);
        existing.nativeState = state;
        existing.timer = interval;
        existing.lastComponent = comp;
      } else {
        const record = { nativeState: state, timer: interval, lastComponent: comp, anchor };
        activeTimers.add(record);
        if (anchor) pinnedCalls.set(anchor, record);
      }
    } else if (anchor && pinnedCalls.has(anchor) && (!options?.isPartial || options?.isError)) {
      unpin(pinnedCalls.get(anchor), anchor);
    }
  }

  function trackedOriginalCall(args, theme, ctx) {
    const nativeState = stateFor(currentAnchor);
    return originalRenderCall(args, theme, { ...(ctx ?? {}), cwd: ctx?.cwd ?? cwd, state: nativeState });
  }

  function trackedOriginalResult(result, options, theme, ctx) {
    const anchor = currentAnchor;
    const nativeState = stateFor(anchor);
    let comp;
    try {
      comp = originalRenderResult(result, options, theme, { ...(ctx ?? {}), cwd: ctx?.cwd ?? cwd, state: nativeState });
    } catch (error) {
      if (nativeState.interval !== undefined) {
        clearInterval(nativeState.interval);
        nativeState.interval = undefined;
      }
      throw error;
    }
    syncInterval(nativeState, comp, anchor, options);
    return comp;
  }

  function renderNativeCall(args, theme, context) {
    const anchor = anchorOf(context);
    const nativeState = stateFor(anchor);
    if (typeof originalRenderCall === 'function') {
      try {
        const comp = originalRenderCall(args, theme, { ...(context ?? {}), cwd: context?.cwd ?? cwd, state: nativeState });
        if (isComponent(comp)) return comp;
      } catch { /* fall through to sanitized text */ }
    }
    return createTextComponent(fitWidth(toolName, 80), { TextCtor });
  }

  function renderNativeResult(result, options = {}, theme, context, { disposed = false } = {}) {
    const anchor = anchorOf(context);
    const nativeState = stateFor(anchor);
    const isPartial = options?.isPartial === true || (options?.isPartial === undefined && context?.isPartial === true);
    const isError = options?.isError === true || result?.isError === true || (options?.isError === undefined && context?.isError === true);
    if (typeof originalRenderResult === 'function') {
      try {
        const prev = anchor ? pinnedCalls.get(anchor)?.lastComponent : undefined;
        const nativeCtx = { ...(context ?? {}), cwd: context?.cwd ?? cwd, state: nativeState, lastComponent: prev };
        const comp = originalRenderResult(result, { ...options, isPartial, isError }, theme, nativeCtx);
        if (disposed) {
          if (nativeState.interval !== undefined) {
            clearInterval(nativeState.interval);
            nativeState.interval = undefined;
          }
          const pinned = anchor ? pinnedCalls.get(anchor) : undefined;
          if (pinned) unpin(pinned, anchor);
        } else {
          syncInterval(nativeState, comp, anchor, { isPartial, isError });
        }
        if (isComponent(comp)) return comp;
      } catch {
        if (nativeState.interval !== undefined) {
          clearInterval(nativeState.interval);
          nativeState.interval = undefined;
        }
        const pinned = anchor ? pinnedCalls.get(anchor) : undefined;
        if (pinned) unpin(pinned, anchor);
      }
    }
    return createTextComponent(fitWidth(`${toolName}: revoked`, 80), { TextCtor });
  }

  function renderCall(args, theme, context) {
    const localTheme = getLocalTheme(theme);
    currentAnchor = anchorOf(context);
    try {
      return dispatch.renderCall(args, localTheme, context);
    } finally {
      currentAnchor = null;
    }
  }

  function renderResult(result, options = {}, theme, context) {
    const localTheme = getLocalTheme(theme);
    const anchor = anchorOf(context);
    const isPartial = options?.isPartial === true || (options?.isPartial === undefined && context?.isPartial === true);
    const isError = options?.isError === true || result?.isError === true || (options?.isError === undefined && context?.isError === true);
    const pinned = anchor ? pinnedCalls.get(anchor) : undefined;

    if (pinned) {
      if (isPartial && !isError && typeof originalRenderResult === 'function') {
        try {
          const nativeCtx = { ...(context ?? {}), cwd: context?.cwd ?? cwd, state: pinned.nativeState, lastComponent: pinned.lastComponent };
          const comp = originalRenderResult(result, { ...options, isPartial, isError }, localTheme, nativeCtx);
          if (isComponent(comp)) {
            syncInterval(pinned.nativeState, comp, anchor, { isPartial, isError });
            return comp;
          }
        } catch {
          unpin(pinned, anchor);
        }
      } else {
        unpin(pinned, anchor);
      }
    }

    currentAnchor = anchor;
    try {
      return dispatch.renderResult(result, options, localTheme, context);
    } finally {
      currentAnchor = null;
    }
  }

  return {
    trackedOriginalCall,
    trackedOriginalResult,
    renderCall,
    renderResult,
    renderNativeCall,
    renderNativeResult,
    clearAll,
  };
}
