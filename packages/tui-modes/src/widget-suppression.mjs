export const DUPLICATE_LEFT_WIDGET_KEYS = Object.freeze(['todo-sidebar', 'job-widgets', 'omo-task', 'omo-dag']);
const DUPLICATE_KEY_SET = new Set(DUPLICATE_LEFT_WIDGET_KEYS);
const layoutSym = Symbol.for('@earendil-works/pi-tui/layout-node');

function matchDuplicateComponent(component) {
  if (!component || typeof component !== 'object') return null;
  if (component.constructor?.name === 'TodoWidgetComponent' ||
    (typeof component.updateDisplay === 'function' && 'completionKeys' in component && 'model' in component)) {
    return 'todo-sidebar';
  }
  if (component.constructor?.name === 'JobWidgetAreaComponent') {
    return 'job-widgets';
  }
  return null;
}

function findDuplicateComponents(root, seen = new Set(), out = []) {
  if (!root || typeof root !== 'object' || seen.has(root)) return out;
  seen.add(root);
  const key = matchDuplicateComponent(root);
  if (key) out.push({ key, component: root });
  const node = root[layoutSym]?.();
  if (node?.component) findDuplicateComponents(node.component, seen, out);
  if (Array.isArray(node?.entries)) {
    for (const entry of node.entries) findDuplicateComponents(entry?.component, seen, out);
  }
  if (Array.isArray(root.children)) {
    for (const child of root.children) findDuplicateComponents(child, seen, out);
  }
  return out;
}

function canAssignProperty(obj, key) {
  let cur = obj;
  while (cur) {
    const desc = Object.getOwnPropertyDescriptor(cur, key);
    if (desc) {
      if ('value' in desc) return Boolean(desc.writable);
      return typeof desc.set === 'function';
    }
    cur = Object.getPrototypeOf(cur);
  }
  return Boolean(obj && Object.isExtensible(obj));
}

export function createWidgetSuppression({ ctx, isDocked } = {}) {
  const ui = ctx?.ui;
  const baseSetter = ui?.setWidget;
  const canWrap = typeof baseSetter === 'function' && canAssignProperty(ui, 'setWidget');
  const captured = new Map();
  const hiddenByUs = new Set();
  const preMounted = new Map();
  let checkDocked = isDocked;
  let lastDocked = false;
  let disposed = false;

  const active = () => !disposed && Boolean(checkDocked?.());

  function restorePreMounted(key) {
    const entry = preMounted.get(key);
    if (!entry) return;
    entry.component.render = entry.originalRender;
    entry.component.invalidate?.();
    preMounted.delete(key);
  }

  function capturePreMounted(tui) {
    const roots = tui?.getMountedRoots?.();
    if (!Array.isArray(roots)) return;
    for (const root of roots) {
      for (const { key, component } of findDuplicateComponents(root)) {
        if (captured.has(key) || preMounted.has(key)) continue;
        if (typeof component.render !== 'function') continue;
        const originalRender = component.render;
        component.render = function render(columns) {
          return active() ? [] : originalRender.call(this, columns);
        };
        component.invalidate?.();
        preMounted.set(key, { component, originalRender });
      }
    }
  }

  function wrappedSetWidget(key, content, options) {
    if (!DUPLICATE_KEY_SET.has(key)) {
      return baseSetter.call(this, key, content, options);
    }
    if (content === undefined) {
      captured.delete(key);
      hiddenByUs.delete(key);
      restorePreMounted(key);
      return baseSetter.call(this, key, undefined, options);
    }
    restorePreMounted(key);
    captured.set(key, { content, options });
    if (active()) {
      hiddenByUs.add(key);
      return baseSetter.call(this, key, undefined, options);
    }
    hiddenByUs.delete(key);
    return baseSetter.call(this, key, content, options);
  }

  if (canWrap) {
    ui.setWidget = wrappedSetWidget;
  }

  function sync(tui) {
    if (disposed) return;
    const docked = active();
    if (docked) {
      capturePreMounted(tui);
      for (const key of DUPLICATE_LEFT_WIDGET_KEYS) {
        if (captured.has(key) && !hiddenByUs.has(key) && typeof baseSetter === 'function') {
          hiddenByUs.add(key);
          baseSetter.call(ui, key, undefined, captured.get(key)?.options);
        }
      }
    } else {
      for (const key of [...hiddenByUs]) {
        hiddenByUs.delete(key);
        const entry = captured.get(key);
        if (entry && typeof baseSetter === 'function') {
          baseSetter.call(ui, key, entry.content, entry.options);
        }
      }
    }
    if (docked !== lastDocked) {
      lastDocked = docked;
      for (const entry of preMounted.values()) entry.component.invalidate?.();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const key of [...preMounted.keys()]) restorePreMounted(key);
    for (const key of [...hiddenByUs]) {
      hiddenByUs.delete(key);
      const entry = captured.get(key);
      if (entry && typeof baseSetter === 'function') {
        baseSetter.call(ui, key, entry.content, entry.options);
      }
    }
    if (canWrap && ui && ui.setWidget === wrappedSetWidget) {
      ui.setWidget = baseSetter;
    }
    captured.clear();
  }

  return {
    setIsDocked(fn) { checkDocked = fn; },
    sync,
    dispose,
    get suppressedKeys() {
      const keys = [...hiddenByUs];
      for (const key of ['todo-sidebar', 'job-widgets']) {
        if (active() && preMounted.has(key) && !hiddenByUs.has(key)) keys.push(key);
      }
      return keys;
    },
  };
}
