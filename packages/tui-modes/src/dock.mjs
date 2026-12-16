import { createDockPane } from './dock-pane.mjs';

// Provided by the interactive host, not a dependency of the standalone viewers.
const sdk = await import('@earendil-works/pi-tui').catch(error => {
  if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code) &&
      error.message.includes("'@earendil-works/pi-tui'")) return {};
  throw error;
});
const layout = Symbol.for('@earendil-works/pi-tui/layout-node');
const owned = Symbol.for('omo.herdr.dashboard.split');
const fixed = (component, basis) => ({ component, basis, shrink: 0 });

export function dockSize({ columns, rows }, minColumns = 120) {
  if (columns < Math.max(120, minColumns) || rows < 19) return;
  const width = Math.round(columns * 0.4625);
  const top = Math.floor((rows - 1) / 2);
  return { width, left: Math.floor(width / 2), top, bottom: rows - top - 1 };
}

// Senpi exposes a stable TUI reference, but replaces the renderer on mode
// switches. Only wrap the single mounted fullscreen chat stack, never the
// regular screen's child list or an implicit transcript viewport.
function mounted(tui) {
  if (tui.mode !== 'fullscreen' || typeof tui.setLayoutRoot !== 'function' ||
      typeof tui.getMountedRoots !== 'function') return;
  const roots = tui.getMountedRoots();
  if (roots.length === 1 && roots !== tui.children) return roots[0];
}

function transcriptOf(root) {
  const stack = root?.[layout]?.();
  if (stack?.type !== 'vstack') return;
  return stack.entries.find(({ component }) => {
    const node = component[layout]?.();
    return node?.type === 'scroll' && node.state.primary;
  })?.component;
}

export function supportsDock(tui) {
  const root = mounted(tui);
  return Boolean(root?.[owned] || transcriptOf(root));
}

export function mountDock({ tui, theme, language, snapshotGetter, minColumns, suppressed, onVisibilityChange }) {
  const original = mounted(tui);
  const transcript = transcriptOf(original);
  if (!transcript) return;
  // Native ESM extensions need not resolve the host's bundled SDK. Keep its
  // Container identity for focus traversal, even if another SDK is on disk.
  // Senpi's stack renderer dispatches on the shared layout-node descriptor.
  const VStack = original.constructor;
  const ScrollView = transcript.constructor;
  const HStack = sdk.VStack === VStack ? sdk.HStack : class extends VStack {
    [layout]() { return { ...super[layout](), type: 'hstack' }; }
  };
  // HStack measures even stretched children before allocating their rows.
  // These columns fill the viewport: never render the transcript twice or
  // clamp pane scroll positions at the wider, speculative measurement width.
  class FullHeight extends VStack {
    render() { return []; }
  }
  const chat = new FullHeight([{ component: original, basis: 0, grow: 1 }]);
  const size = () => !suppressed() && dockSize(tui.terminal, minColumns);
  const border = text => theme?.fg?.('border', text) ?? text;
  const paneControllers = [];
  const panes = ['todo', 'collab', 'tasks', 'dag'].map((role, index) => {
    const rows = () => index < 2 ? size().top : size().bottom;
    const pane = createDockPane(role, { language, snapshotGetter, rows, border });
    paneControllers.push(pane);
    // A distinct viewport anchors a drag to its source pane. The inner
    // renderer, not this viewport, scrolls the body under its pinned chrome.
    return new ScrollView(pane, { scrollbar: 'hidden', overscroll: 'contain' });
  });
  const divider = {
    invalidate() {},
    render(columns) {
      const half = Math.floor(columns / 2);
      return [border('┣' + '━'.repeat(half - 1) + '╋' + '━'.repeat(columns - half - 1))];
    },
    handleMouse(event) {
      if (event.type === 'wheel') return { handled: true, render: false };
    },
  };
  function grid({ width, left, top, bottom }) {
    const pair = i => new HStack([fixed(panes[i], left), fixed(panes[i + 1], width - left)]);
    return new FullHeight([fixed(pair(0), top), fixed(divider, 1), fixed(pair(2), bottom)]);
  }

  let lastVisible;
  // Allocation happens before layout on each frame, including resizes with
  // no new snapshot. Do not replace the root during a render or take focus.
  class Split extends HStack {
    [owned] = true;
    render(width) { return original.render(width); }
    [layout]() {
      const dimensions = size();
      const nextVisible = Boolean(dimensions);
      if (nextVisible !== lastVisible) {
        lastVisible = nextVisible;
        onVisibilityChange?.(nextVisible);
      }
      const entries = [{ component: chat, basis: 0, grow: 1 }];
      if (dimensions) {
        if (this.width !== dimensions.width || this.height !== tui.terminal.rows) {
          this.width = dimensions.width;
          this.height = tui.terminal.rows;
          this.grid = grid(dimensions);
        }
        entries.push(fixed(this.grid, dimensions.width));
      }
      return { ...super[layout](), entries };
    }
  }
  const root = new Split([chat, ...panes]);
  const attached = () => mounted(tui) === root;
  const visible = () => attached() && Boolean(size());
  function resetFollow() {
    let changed = false;
    for (const pane of paneControllers) {
      if (pane.resetFollow()) changed = true;
    }
    if (changed) tui.requestRender?.();
    return changed;
  }
  chat.handleMouse = event => {
    if (visible() && (event?.type === 'press' || event?.type === 'wheel')) resetFollow();
  };
  const removeInputListener = typeof tui.addInputListener === 'function'
    ? tui.addInputListener(data => {
      if (!visible() || typeof data !== 'string' || data.length === 0) return;
      if (data === '\x1b[I' || data === '\x1b[O' || data.startsWith('\x1b[<')) return;
      resetFollow();
    })
    : undefined;
  tui.setLayoutRoot(root);
  lastVisible = visible();
  return {
    attached,
    visible,
    resetFollow,
    invalidate() { for (const pane of panes) pane.invalidate(); },
    dispose() {
      removeInputListener?.();
      if (attached()) tui.setLayoutRoot(original);
      // Never dispose the borrowed chat, its editor, or its transcript.
      for (const pane of panes) pane.dispose();
    },
  };
}
