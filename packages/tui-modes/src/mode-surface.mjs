import { sanitizeText } from './lifecycle-scope.mjs';
import { createDashboardOverlay } from './overlay.mjs';
import { createSidePanel } from './panel.mjs';
import { PRESET_NAMES } from './presets.mjs';
import { createSummarySurface } from './summary.mjs';
import { truncateToWidth } from './terminal-width.mjs';

// A slot receives a detached snapshot, never the store or the host UI.
function slotLines(entry, snapshot, options) {
  const hook = entry.value?.render ?? entry.value?.text ?? entry.value?.label ?? entry.value;
  const value = typeof hook === 'function' ? hook(structuredClone(snapshot), options) : hook;
  const lines = Array.isArray(value) ? value : [value];
  return lines.filter(line => typeof line === 'string')
    .map(line => truncateToWidth(sanitizeText(line), options.columns));
}

export function createModeSurface({ ctx, pi, config, language, saved, registry, notify }) {
  const resources = new DisposableStack();
  const preset = PRESET_NAMES.includes(saved?.preset) ? saved.preset : config.preset;
  let overrides = typeof saved?.panelEnabled === 'boolean' ? { panel: { enabled: saved.panelEnabled } } : {};
  let resolved = registry.resolve({ config: { ...config, preset }, overrides });
  let snapshot, tui, panel, modalOpen = false, revision = 0;
  let layers = new DisposableStack();
  const snapshotGetter = () => snapshot;
  const summaryConfig = {
    get preset() { return resolved.slots.summary[0]?.value?.mode ?? resolved.preset; },
    footerMode: resolved.config.footerMode,
  };
  const overlay = createDashboardOverlay({ ctx, config: resolved.config, snapshotGetter, language,
    onVisibilityChange(open) {
      modalOpen = open;
      panel?.setModalOpen(open);
    },
  });

  function onTui(host) {
    if (tui === host || resources.disposed) return;
    panel?.dispose();
    tui = host;
    panel = createSidePanel({ pi, tui, config: resolved.config, theme: ctx.ui.theme, snapshotGetter, language });
    panel.setModalOpen(modalOpen);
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

  let summary;
  try {
    resources.defer(() => panel?.dispose());
    resources.defer(() => overlay.dispose());
    resources.defer(() => layers.dispose());
    for (const warning of resolved.warnings) notify(warning);
    summary = createSummarySurface({ ctx, config: summaryConfig, onTui, language });
    resources.defer(() => summary.dispose());
    widgets();
  } catch (error) {
    resources.dispose();
    throw error;
  }
  return {
    update, resolve, toggleOverlay, dispose: () => resources.dispose(),
    get config() { return resolved.config; },
    get activeOverlays() { return Number(panel?.enabled === true) + Number(modalOpen); },
  };
}
