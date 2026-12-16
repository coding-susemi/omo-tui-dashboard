import { clean } from '../../dag/src/model.mjs';
import { DEFAULT_CONFIG } from './config.mjs';
import { SPINNER_INTERVAL_MS, dockNeedsSpinner, dockNeedsTick } from './dock-pane.mjs';
import { mountDock, supportsDock } from './dock.mjs';
import { subscribeBus } from './lifecycle-scope.mjs';
import { PRESETS } from './presets.mjs';
import { renderSummaryLines } from './summary.mjs';
import { truncateToWidth, visibleWidth } from './terminal-width.mjs';

const { nonCapturing, anchor, width, minWidth, maxHeight } = PRESETS['side-panel'].slots.panel;
const minRows = 18;
const validId = id => typeof id === 'string' && id.trim().length > 0;

function boxedRows(snapshot, columns, { theme, language, shortcut }) {
  const border = text => theme?.fg?.('border', text) ?? text;
  const edge = border('│');
  const rule = '─'.repeat(columns - 2);
  const inner = columns - 4;
  const row = text => `${edge} ${text}${' '.repeat(Math.max(0, inner - visibleWidth(text)))} ${edge}`;
  const lines = renderSummaryLines(snapshot, { columns: inner, theme, language });
  const hint = truncateToWidth(`${shortcut} dismiss`, inner);
  return [
    border(`╭${rule}╮`),
    ...lines.map(row),
    border(`├${rule}┤`),
    row(theme?.fg?.('dim', hint) ?? hint),
    border(`╰${rule}╯`),
  ];
}

export function createSidePanel({ pi, tui, theme, config = DEFAULT_CONFIG, snapshotGetter, language, onDockVisibilityChange }) {
  const minColumns = config.panel?.minColumns ?? DEFAULT_CONFIG.panel.minColumns;
  const shortcut = clean(config.keybindings?.panel ?? DEFAULT_CONFIG.keybindings.panel).trim();
  const resources = new DisposableStack();
  const blockedIds = new Set(), blockingQuestionIds = new Set(), asyncQuestionIds = new Set();
  let uiPromptActive = false, modalOpen = false, enabled = false;
  let handle, cache, dock, clock;
  const suppressed = () => uiPromptActive || blockedIds.size > 0 || blockingQuestionIds.size > 0 || modalOpen;

  const component = {
    invalidate() { cache = undefined; },
    render(columns) {
      if (resources.disposed || !Number.isInteger(columns) || columns < 4) return [];
      // The source clones on snapshot(). Read once per change, not on every editor repaint.
      if (cache?.columns !== columns) {
        const lines = boxedRows(snapshotGetter(), columns, { theme, language, shortcut });
        cache = { columns, lines };
      }
      return cache.lines;
    },
  };

  function refresh() {
    if (resources.disposed) return;
    component.invalidate();
    reconcileDock();
    dock?.invalidate();
    if (enabled && !suppressed()) tui.requestRender();
  }

  function releaseDock() {
    clearInterval(clock);
    clock = undefined;
    dock?.dispose();
    dock = undefined;
    onDockVisibilityChange?.(false);
  }

  function reconcileDock() {
    if (!enabled || dock?.attached() || !supportsDock(tui)) return false;
    const next = mountDock({
      tui, theme, language, snapshotGetter, minColumns, suppressed,
      onVisibilityChange: nextVisible => onDockVisibilityChange?.(nextVisible),
    });
    if (!next) return false;
    dock?.dispose();
    dock = next;
    handle?.setHidden(true);
    onDockVisibilityChange?.(dock.visible());
    if (clock) return true;
    // The source publishes only on data changes. Advance active worker/DAG
    // spinners at 125 ms (8 FPS, matching standalone viewer) while keeping host
    // reconciliation and collab-only ticks at 1000 ms.
    let ticks = 0;
    clock = setInterval(() => {
      const checkHost = (ticks++ & 7) === 0;
      const remounted = checkHost ? reconcileDock() : false;
      const snapshot = dock?.visible() ? snapshotGetter() : undefined;
      if (remounted || (snapshot && (dockNeedsSpinner(snapshot) || (checkHost && dockNeedsTick(snapshot))))) {
        tui.requestRender();
      }
    }, SPINNER_INTERVAL_MS);
    clock.unref?.();
    return true;
  }

  function toggle(next = !enabled) {
    if (resources.disposed || typeof next !== 'boolean') return false;
    if (enabled === next) {
      reconcileDock();
      return true;
    }
    if (!next) {
      enabled = false;
      releaseDock();
      handle?.setHidden(true);
      return true;
    }
    if (supportsDock(tui)) {
      enabled = true;
      reconcileDock();
      enabled = Boolean(dock?.attached());
      return enabled;
    }
    // Hosts without a fullscreen layout keep the original passive panel.
    if (!handle) {
      handle = tui.showOverlay(component, {
        nonCapturing, anchor, width, minWidth, maxHeight,
        margin: { top: 1, right: 1, bottom: 7 },
        visible: (w, h) => !resources.disposed && w >= minColumns && h >= minRows && !suppressed(),
      });
      resources.defer(() => handle.hide());
    }
    handle.setHidden(!next);
    enabled = next;
    return true;
  }

  function transition(apply) {
    return event => {
      if (resources.disposed) return;
      const before = suppressed();
      apply(event);
      const after = suppressed();
      if (after) dock?.resetFollow?.();
      if (before !== after) onDockVisibilityChange?.(dock?.visible() ?? false);
      if (enabled && before !== after) tui.requestRender();
    };
  }

  function blocked(event) {
    const id = event?.id;
    if (!validId(id)) return;
    if (event.active === false) blockedIds.delete(id);
    if (event.active === true && !asyncQuestionIds.has(id)) blockedIds.add(id);
  }

  function asked(event) {
    const request = event?.request;
    const id = request?.requestId;
    if (!validId(id)) return;
    if (request.waitForAnswer === false) {
      asyncQuestionIds.add(id);
      blockedIds.delete(id); // A host block can arrive before the question's wait mode.
    } else {
      blockingQuestionIds.add(id);
    }
  }

  function closed(event) {
    const id = event?.requestId;
    blockingQuestionIds.delete(id);
    asyncQuestionIds.delete(id);
  }

  function reset() {
    uiPromptActive = modalOpen = false;
    blockedIds.clear();
    blockingQuestionIds.clear();
    asyncQuestionIds.clear();
    dock?.resetFollow?.();
    component.invalidate();
  }

  function dispose() {
    if (resources.disposed) return;
    enabled = false;
    releaseDock();
    reset();
    resources.dispose();
  }

  function listen(bus, name, apply) {
    resources.defer(subscribeBus(bus, name, transition(apply)).off);
  }

  try {
    listen(pi, 'ui_prompt_start', () => { uiPromptActive = true; });
    listen(pi, 'ui_prompt_end', () => { uiPromptActive = false; });
    listen(pi, 'session_start', reset);
    listen(pi.events, 'herdr:blocked', blocked);
    listen(pi.events, 'ask-user:asked', asked);
    listen(pi.events, 'ask-user:closed', closed);
    toggle(config.panel?.enabled ?? PRESETS[config.preset]?.config.panel.enabled ?? false);
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    get enabled() { return enabled; },
    get supportsDock() { return supportsDock(tui); },
    get docked() { return dock?.visible() ?? false; },
    get suppressed() { return suppressed(); },
    setModalOpen: transition(open => { modalOpen = open === true; }),
    toggle, refresh, dispose,
  };
}
