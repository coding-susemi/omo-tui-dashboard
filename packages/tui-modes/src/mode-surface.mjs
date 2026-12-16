import { sanitizeText } from './lifecycle-scope.mjs';
import { createDashboardOverlay } from './overlay.mjs';
import { createSidePanel } from './panel.mjs';
import { PRESET_NAMES } from './presets.mjs';
import { TOOL_RENDER_PRESETS } from './renderers.mjs';
import { createSummarySurface } from './summary.mjs';
import { truncateToWidth } from './terminal-width.mjs';
import { createDynamicLocalTheme, isKnownThemePreset, resolveLayoutPreset, resolveThemePreset } from './theme-presets.mjs';
import { createWidgetSuppression } from './widget-suppression.mjs';

const RENDERER_PRESET_SET = new Set(['off', ...TOOL_RENDER_PRESETS]);

// A slot receives a detached snapshot, never the store or the host UI.
function slotLines(entry, snapshot, options) {
  const hook = entry.value?.render ?? entry.value?.text ?? entry.value?.label ?? entry.value;
  const value = typeof hook === 'function' ? hook(structuredClone(snapshot), options) : hook;
  const lines = Array.isArray(value) ? value : [value];
  return lines.filter(line => typeof line === 'string')
    .map(line => truncateToWidth(sanitizeText(line), options.columns));
}

export function createModeSurface({ ctx, pi, config, language, saved, registry, notify, widgetSuppression }) {
  const resources = new DisposableStack();
  const suppression = widgetSuppression ?? createWidgetSuppression({ ctx });
  const preset = PRESET_NAMES.includes(saved?.preset) ? saved.preset : config.preset;
  let overrides = typeof saved?.panelEnabled === 'boolean' ? { panel: { enabled: saved.panelEnabled } } : {};
  let resolved = registry.resolve({ config: { ...config, preset }, overrides });
  let themePreset = isKnownThemePreset(saved?.theme)
    ? saved.theme
    : resolveThemePreset(resolved.config.themePreset);
  let rendererPreset = RENDERER_PRESET_SET.has(saved?.renderer)
    ? saved.renderer
    : (resolved.config.builtinToolRenderers && resolved.config.builtinToolRenderers !== 'off'
      ? resolved.config.builtinToolRenderers
      : 'standard');
  let snapshot, tui, panel, modalOpen = false, revision = 0;
  let layers = new DisposableStack();
  suppression.setIsDocked(() => Boolean(panel?.docked));
  const snapshotGetter = () => snapshot;
  const localTheme = createDynamicLocalTheme({
    getBaseTheme: () => ctx.ui?.theme,
    getThemePreset: () => themePreset,
    getModTheme: () => resolved.slots.theme[0]?.value ?? null,
  });
  const summaryConfig = {
    get preset() { return resolved.slots.summary[0]?.value?.mode ?? resolved.preset; },
    get docked() { return panel?.docked; },
    footerMode: resolved.config.footerMode,
  };
  const overlay = createDashboardOverlay({ ctx, config: resolved.config, snapshotGetter, theme: localTheme, language,
    onVisibilityChange(open) {
      modalOpen = open;
      panel?.setModalOpen(open);
    },
  });

  function onTui(host) {
    if (tui === host || resources.disposed) return;
    panel?.dispose();
    tui = host;
    panel = createSidePanel({
      pi, tui, config: resolved.config, theme: localTheme, snapshotGetter, language,
      onDockVisibilityChange: () => suppression.sync(tui),
    });
    panel.setModalOpen(modalOpen);
    suppression.sync(tui);
  }

  function invalidateTui(activeCtx) {
    const hostTui = tui ?? activeCtx?.tui ?? activeCtx?.ui?.tui;
    hostTui?.invalidate?.();
    hostTui?.requestRender?.();
  }

  function render(entry, columns) {
    if (!snapshot) return [];
    return slotLines(entry, snapshot, { columns, language, preset: resolved.preset });
  }

  function widgets() {
    layers.dispose();
    layers = new DisposableStack();
    const owned = layers;
    for (const entry of resolved.slots.widget) {
      const key = `tui-modes:${entry.namespace}`;
      owned.defer(() => ctx.ui.setWidget(key, undefined));
      ctx.ui.setWidget(key, () => ({
        invalidate() {},
        render: columns => owned.disposed ? [] : render(entry, columns),
      }), { placement: 'aboveEditor' });
    }
    for (const entry of resolved.slots.status) {
      owned.defer(() => ctx.ui.setStatus(`tui-modes:${entry.namespace}`, undefined));
    }
  }

  function update(next) {
    if (resources.disposed) return;
    snapshot = next;
    panel?.refresh();
    for (const entry of resolved.slots.status) {
      ctx.ui.setStatus(`tui-modes:${entry.namespace}`, render(entry, tui?.terminal?.columns ?? 80)[0]);
    }
    summary.update(next, revision);
  }

  function updateQuota(nextQuota) {
    if (resources.disposed) return;
    summary.updateQuota?.(nextQuota);
  }

  function resolve(next = resolved.preset, patch) {
    if (resources.disposed) return false;
    overrides = { ...overrides, ...patch };
    resolved = registry.resolve({ config: { ...config, preset: next }, overrides });
    revision++;
    panel?.toggle(resolved.config.panel.enabled);
    widgets();
    if (snapshot) update(snapshot);
    return true;
  }

  function toggleOverlay() {
    if (resources.disposed) return false;
    if (modalOpen) {
      overlay.close();
      return { ok: true, overlay: false };
    }
    // The command queue must resume at mount, not wait for the next toggle to dismiss it.
    const accepted = Promise.withResolvers();
    let mounted = false;
    const lifetime = overlay.open(() => {
      mounted = true;
      accepted.resolve({ ok: true, overlay: true });
    });
    void lifetime.then(() => accepted.resolve(false), error => {
      if (!mounted) accepted.reject(error);
      else if (!resources.disposed) notify(error.message);
    });
    return accepted.promise;
  }

  function setThemePreset(next, activeCtx) {
    if (resources.disposed || !isKnownThemePreset(next)) return false;
    themePreset = next;
    revision++;
    panel?.refresh();
    if (snapshot) update(snapshot);
    else summary.update(undefined, revision);
    invalidateTui(activeCtx);
    return { ok: true, theme: themePreset };
  }

  function setRendererPreset(next, activeCtx) {
    if (resources.disposed || !RENDERER_PRESET_SET.has(next)) return false;
    rendererPreset = next;
    revision++;
    invalidateTui(activeCtx);
    return { ok: true, renderer: rendererPreset };
  }

  function getModRenderer(query) {
    if (resources.disposed || !query) return null;
    const slotKey = query.slot === 'entry'
      ? 'entryRenderer'
      : query.slot === 'message'
        ? 'messageRenderer'
        : 'toolRenderer';
    const entry = resolved.slots[slotKey]?.[0];
    if (!entry) return null;
    return { [slotKey]: entry };
  }

  let summary;
  try {
    resources.defer(() => panel?.dispose());
    resources.defer(() => suppression.dispose());
    resources.defer(() => overlay.dispose());
    resources.defer(() => layers.dispose());
    for (const warning of resolved.warnings) notify(warning);
    summary = createSummarySurface({ ctx, config: summaryConfig, theme: localTheme, onTui, language });
    resources.defer(() => summary.dispose());
    widgets();
  } catch (error) {
    resources.dispose();
    throw error;
  }
  return {
    update, updateQuota, resolve, toggleOverlay, setThemePreset, setRendererPreset, getModRenderer,
    dispose: () => resources.dispose(),
    get config() { return resolved.config; },
    get docked() { return Boolean(panel?.docked); },
    get useDock() { return resolved.preset !== 'overlay' && panel?.supportsDock; },
    get themePreset() { return themePreset; },
    get rendererPreset() { return rendererPreset; },
    get revision() { return revision; },
    get theme() { return localTheme; },
    get layout() { return resolveLayoutPreset(resolved.slots.layout[0]?.value ?? resolved.config.layoutPreset); },
    get activeOverlays() { return Number(panel?.enabled === true) + Number(modalOpen); },
  };
}
