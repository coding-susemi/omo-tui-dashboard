import { subscribeBus } from './lifecycle-scope.mjs';
import { createModHost, MOD_EVENT_CHANNELS } from './mod-contract.mjs';
import { createModRegistry } from './registry.mjs';

// Other extensions can register at factory time. Hold queries until the trusted
// directory has been scanned and the dashboard can actually accept commands.
export function createSessionMods(bus) {
  const registry = createModRegistry();
  const pending = [];
  const warnings = [];
  let notify, ready = false, answer;
  const events = bus && {
    emit: (name, payload) => bus.emit(name, payload),
    on(name, handler) {
      if (name !== MOD_EVENT_CHANNELS.query) return subscribeBus(bus, name, handler).off;
      answer = handler;
      return subscribeBus(bus, name, query => {
        if (ready) handler(query);
        else pending.push(query);
      }).off;
    },
  };
  const host = createModHost({ registry, events, warnings(message) {
    if (notify) notify(message);
    else warnings.push(message);
  } });
  return {
    host, registry,
    attach(sink) {
      notify = sink;
      for (const warning of warnings.splice(0)) notify(warning);
    },
    publish() {
      ready = true;
      for (const query of pending.splice(0)) answer(query);
      host.emitReady();
    },
  };
}
