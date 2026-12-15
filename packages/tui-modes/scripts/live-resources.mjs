// Runs only inside the isolated host. Keep ownership independent of the
// dashboard's mutable references, which are dropped before shutdown resolves.
import { createHook } from 'node:async_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { setImmediate } from 'node:timers/promises';
import { getCallSites } from 'node:util';

function observeHandles() {
  const handles = new Map();
  const closing = new Set();
  let drained;
  const hook = createHook({
    init(id, type) {
      if (type !== 'Timeout' && type !== 'FSEVENTWRAP') return;
      // Only direct allocations from the installed dashboard. A host timer
      // indirectly triggered by setWidget/requestRender is not ours.
      const frames = getCallSites(16).slice(1).filter(frame => !frame.scriptName.startsWith('node:'));
      // Senpi installs one handle-tracking wrapper around global timers.
      const wrapped = type === 'Timeout' && frames[0]?.scriptName.includes('/dist/bundle/chunks/');
      const caller = frames[wrapped ? 1 : 0];
      const file = caller?.scriptName.replaceAll('\\', '/').split('/herdr-dashboard/integration/')[1];
      if (!file) return;
      handles.set(id, { id, type, source: `${file}:${caller.lineNumber}`, destroyed: false });
      if (type === 'FSEVENTWRAP') closing.add(id);
    },
    destroy(id) {
      const record = handles.get(id);
      if (record) record.destroyed = true;
      if (closing.delete(id) && !closing.size) drained?.();
    },
  }).enable();
  return {
    async finish() {
      // Check timers immediately after Node flushes pending destroy hooks.
      // Only Windows watcher close completions get an asynchronous drain;
      // do not let an omitted clearTimeout pass by waiting for expiration.
      try {
        await setImmediate();
        const timers = [...handles.values()].filter(item => item.type === 'Timeout').map(item => ({ ...item }));
        if (closing.size) {
          const closed = Promise.withResolvers();
          drained = closed.resolve;
          const deadline = setTimeout(drained, 1000);
          try { await closed.promise; } finally { clearTimeout(deadline); }
        }
        return [...timers, ...[...handles.values()].filter(item => item.type === 'FSEVENTWRAP')];
      } finally {
        hook.disable();
      }
    },
  };
}

function observeBus(bus, inject) {
  const registrations = [];
  const witness = Object.freeze({ enabled: false });
  const events = Object.create(bus, {
    on: { value(channel, handler) {
      const item = { channel, released: false, deliveredAfterStop: false };
      const off = bus.on(channel, data => {
        if (data === witness) {
          item.deliveredAfterStop = true;
          return;
        }
        return handler(data);
      });
      registrations.push(item);
      return () => {
        if (inject && channel === 'config-watch:ready') {
          throw new Error('QA injected config-watch:ready detach failure');
        }
        const result = off();
        item.released = result !== false;
        return result;
      };
    } },
  });
  return {
    events,
    check() {
      // The real Senpi bus uses synchronous EventEmitter delivery. A
      // successful-looking no-op disposer still receives the identity token.
      for (const channel of new Set(registrations.map(item => item.channel))) bus.emit(channel, witness);
      return registrations;
    },
  };
}

function observeSurfaces() {
  const overlays = [];
  const layouts = [];
  const hosts = new WeakMap();
  function mounted(tui, kind, component) {
    const entry = tui.overlayStack.find(item => item.component === component);
    if (!entry) throw new Error(`Cannot identify mounted ${kind} in the native overlay stack`);
    const item = { kind, released: false };
    overlays.push(() => ({ ...item, attached: tui.overlayStack.includes(entry) }));
    return item;
  }
  function widgetHost(tui) {
    if (hosts.has(tui)) return hosts.get(tui);
    // The widget receives a scoped facade. Calling the inherited setter
    // with that facade as `this` would shadow the real fullscreen root.
    let pending;
    function setLayoutRoot(component) {
      const previous = tui.layoutRoot;
      const result = tui.setLayoutRoot(component);
      if (previous === component) return result;
      if (tui.layoutRoot !== component) throw new Error('Native layout root did not change');
      if (pending && component === pending.original) {
        pending.record.restored = true;
        pending = undefined;
      } else if (!pending) {
        const record = { wrapped: Boolean(previous && component), restored: false };
        pending = { original: previous, record };
        layouts.push(() => ({ ...record, attached: tui.layoutRoot === component }));
      }
      return result;
    }
    const host = Object.create(tui, {
      invalidate: { value: tui.invalidate.bind(tui) },
      requestRender: { value: tui.requestRender.bind(tui) },
      setLayoutRoot: { value: typeof tui.setLayoutRoot === 'function' ? setLayoutRoot : undefined },
      showOverlay: { value(component, options) {
        const handle = tui.showOverlay(component, options);
        const item = mounted(tui, 'panel', component);
        return Object.create(handle, { hide: { value() {
          const result = handle.hide();
          item.released = true;
          return result;
        } } });
      } },
    });
    hosts.set(tui, host);
    return host;
  }
  function context(ctx) {
    const ui = Object.create(ctx.ui, {
      setWidget: { value(key, factory, options) {
        const observed = typeof factory === 'function'
          ? (tui, theme) => factory(widgetHost(tui), theme) : factory;
        return ctx.ui.setWidget(key, observed, options);
      } },
      custom: { value(factory, options) {
        let host, component, item;
        return ctx.ui.custom((tui, theme, kb, done) => {
          host = tui;
          component = factory(tui, theme, kb, value => {
            const result = done(value);
            item.released = true;
            return result;
          });
          return component;
        }, { ...options, onHandle(handle) {
          item = mounted(host, 'modal', component);
          options.onHandle(handle);
        } });
      } },
    });
    return Object.create(ctx, { ui: { value: ui } });
  }
  return { context, check: () => ({
    overlays: overlays.map(check => check()), layouts: layouts.map(check => check()),
  }) };
}

export function observeDashboard(pi, inject) {
  const handles = observeHandles();
  const bus = observeBus(pi.events, inject);
  const surfaces = observeSurfaces();
  // Wrap only the dashboard's context, never patch a shared UI, global
  // timer, prototype, or the probe's own listeners.
  const dashboardPi = Object.create(pi, {
    events: { value: bus.events },
    on: { value(name, handler, options) {
      const scoped = name === 'session_start' || name === 'session_tree'
        ? (event, ctx) => handler(event, surfaces.context(ctx)) : handler;
      return pi.on(name, scoped, options);
    } },
  });
  return {
    dashboardPi,
    async finish() {
      const listeners = bus.check();
      const resources = await handles.finish();
      return { listeners, resources, ...surfaces.check() };
    },
  };
}
