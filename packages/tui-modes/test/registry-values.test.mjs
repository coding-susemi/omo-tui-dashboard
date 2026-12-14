import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { createModRegistry } from '../src/registry.mjs';

const configWith = (preset, extra = {}) => ({ ...structuredClone(DEFAULT_CONFIG), preset, ...extra });
const mod = (id, slots, extra = {}) => ({ id, apiVersion: 1, slots, ...extra });

test('registerMod preserves callable dispose by reference through listMods and resolve', () => {
  const dispose = () => 'disposed';
  const hook = () => 'hook';
  const registry = createModRegistry();
  const descriptor = mod('dispose-mod', { status: { hook } }, { dispose });
  assert.deepEqual(registry.registerMod(descriptor), { ok: true, id: 'dispose-mod' });
  const firstList = registry.listMods();
  const secondList = registry.listMods();
  assert.equal(Object.hasOwn(firstList[0], 'dispose'), true);
  assert.equal(firstList[0].dispose, dispose);
  assert.equal(secondList[0].dispose, dispose);
  assert.equal(firstList[0].slots.status.hook, hook);
  const resolved = registry.resolve({ config: configWith('standard', { enabledMods: ['dispose-mod'] }) });
  assert.equal(resolved.slots.status[0].value.hook, hook);
  assert.equal(registry.unregisterMod('dispose-mod'), true);
  assert.deepEqual(registry.listMods(), []);
});

test('supported plain records, arrays, and functions are cloned and isolated across listMods and resolve', () => {
  const hook = () => 'hook';
  const nestedHook = function render() { return 'nested'; };
  const source = mod('plain-mod', {
    widget: { hook, list: [{ count: 1 }, nestedHook], meta: { label: 'initial' } },
  });
  const registry = createModRegistry();
  assert.deepEqual(registry.registerMod(source), { ok: true, id: 'plain-mod' });
  source.slots.widget.meta.label = 'after-register';
  const listed = registry.listMods()[0];
  const first = registry.resolve({ config: configWith('standard', { enabledMods: ['plain-mod'] }) });
  assert.equal(listed.slots.widget.hook, hook);
  assert.equal(listed.slots.widget.list[1], nestedHook);
  assert.equal(first.slots.widget[0].value.hook, hook);
  assert.equal(first.slots.widget[0].value.list[1], nestedHook);
  assert.equal(first.slots.widget[0].value.meta.label, 'initial');
  assert.notEqual(first.slots.widget[0].value, listed.slots.widget);

  first.slots.widget[0].value.meta.label = 'mutated-output';
  first.slots.widget[0].value.list[0].count = 99;
  first.slots.widget[0].value.list.push('extra');
  listed.slots.widget.meta.label = 'mutated-list';
  const second = registry.resolve({ config: configWith('standard', { enabledMods: ['plain-mod'] }) });
  assert.equal(second.slots.widget[0].value.meta.label, 'initial');
  assert.deepEqual(second.slots.widget[0].value.list.slice(0, 1), [{ count: 1 }]);
  assert.equal(second.slots.widget[0].value.list.length, 2);
  assert.equal(registry.listMods()[0].slots.widget.meta.label, 'initial');
});

test('registerMod rejects every unsupported non-plain slot value with a clear error', () => {
  class OwnHookWidget {
    constructor() { this.hook = () => 'own'; this.meta = { label: 'alpha' }; }
  }
  class ProtoMethodWidget {
    render() { return 'proto'; }
  }
  const cases = [
    ['class own hook', new OwnHookWidget(), 'OwnHookWidget'],
    ['class prototype method', new ProtoMethodWidget(), 'ProtoMethodWidget'],
    ['Map', new Map([['fn', () => 'mapped']]), 'Map'],
    ['Set', new Set([() => 'set']), 'Set'],
    ['Date', new Date(0), 'Date'],
    ['RegExp', /hook/, 'RegExp'],
  ];
  for (const [label, value, name] of cases) {
    const registry = createModRegistry();
    const result = registry.registerMod(mod('bad-mod', { widget: value }));
    assert.equal(result.ok, false, label);
    assert.equal(result.errors.length, 1, label);
    assert.equal(result.errors[0], `slot "widget": unsupported non-plain object (${name}); use plain objects, arrays, functions, or primitives.`, label);
    assert.deepEqual(registry.listMods(), [], label);
  }
  const nested = createModRegistry().registerMod(mod('nested-bad', { status: { inner: [new Map()] } }));
  assert.equal(nested.ok, false);
  assert.match(nested.errors[0], /slot "status"\.inner\[0\]: unsupported non-plain object \(Map\)/);
  const symbol = createModRegistry().registerMod(mod('symbol-bad', { status: Symbol('hook') }));
  assert.equal(symbol.ok, false);
  assert.match(symbol.errors[0], /slot "status": unsupported symbol value/);
});

test('inline mods and override slots reject unsupported non-plain values while keeping valid layers', () => {
  class OwnHookWidget {
    constructor() { this.hook = () => 'own'; }
  }
  const config = configWith('side-panel', { enabledMods: ['good-mod', 'bad-inline', 'map-inline'] });
  const registry = createModRegistry();
  const good = mod('good-mod', { status: { label: 'good' } });
  const inline = registry.resolve({
    config,
    mods: [good, mod('bad-inline', { widget: new OwnHookWidget() }), mod('map-inline', { widget: new Map() })],
  });
  assert.deepEqual(inline.slots.status.map(entry => entry.namespace), ['mod:good-mod']);
  assert.deepEqual(inline.slots.widget, []);
  assert.equal(inline.warnings.length, 2);
  assert.match(inline.warnings[0], /rejected mod: slot "widget": unsupported non-plain object \(OwnHookWidget\)/);
  assert.match(inline.warnings[1], /rejected mod: slot "widget": unsupported non-plain object \(Map\)/);

  const overridden = registry.resolve({
    config: configWith('side-panel'),
    overrides: { slots: { widget: new Map(), panel: new OwnHookWidget() } },
  });
  assert.deepEqual(overridden.slots.widget, []);
  assert.deepEqual(overridden.slots.panel.map(entry => entry.namespace), ['preset:side-panel']);
  assert.equal(overridden.warnings.length, 2);
  assert.match(overridden.warnings[0], /rejected override slot: overrides\.slots\.widget: unsupported non-plain object \(Map\)/);
  assert.match(overridden.warnings[1], /rejected override slot: overrides\.slots\.panel: unsupported non-plain object \(OwnHookWidget\)/);
});

test('array subclasses and arrays with extra properties are rejected across all three paths', () => {
  class Cards extends Array { render() { return 'cards'; } }
  const subclass = new Cards('a');
  const extra = ['a'];
  extra.render = () => 'extra';
  const extraSymbol = ['a'];
  extraSymbol[Symbol.for('hook')] = () => 'symbol';
  const registry = createModRegistry();
  const cases = [
    ['subclass', subclass, /^slot "widget": unsupported non-plain object \(array subclass Cards\); use plain arrays with elements only\.$/],
    ['extra hook', extra, /^slot "widget": unsupported non-plain array with extra properties \(render\); use plain arrays with elements only\.$/],
    ['extra symbol', extraSymbol, /^slot "widget": unsupported non-plain array with extra properties \(Symbol\(hook\)\); use plain arrays with elements only\.$/],
  ];
  for (const [label, value, pattern] of cases) {
    const result = registry.registerMod(mod('bad-array', { widget: value }));
    assert.equal(result.ok, false, label);
    assert.match(result.errors[0], pattern, label);
    assert.deepEqual(registry.listMods(), [], label);
  }
  const nested = registry.registerMod(mod('nested-bad', { status: { cards: [subclass] } }));
  assert.equal(nested.ok, false);
  assert.match(nested.errors[0], /^slot "status"\.cards\[0\]: unsupported non-plain object \(array subclass Cards\)/);

  const good = mod('good-mod', { status: 'good' });
  const config = configWith('side-panel', { enabledMods: ['good-mod', 'bad-inline', 'bad-extra'] });
  const inline = registry.resolve({
    config,
    mods: [good, mod('bad-inline', { widget: subclass }), mod('bad-extra', { widget: extra })],
  });
  assert.deepEqual(inline.slots.status.map(entry => entry.namespace), ['mod:good-mod']);
  assert.deepEqual(inline.slots.widget, []);
  assert.deepEqual(inline.warnings, [
    'rejected mod: slot "widget": unsupported non-plain object (array subclass Cards); use plain arrays with elements only.',
    'rejected mod: slot "widget": unsupported non-plain array with extra properties (render); use plain arrays with elements only.',
  ]);
  const overridden = registry.resolve({
    config: configWith('side-panel'),
    overrides: { slots: { panel: subclass, widget: extra } },
  });
  assert.deepEqual(overridden.slots.panel.map(entry => entry.namespace), ['preset:side-panel']);
  assert.deepEqual(overridden.slots.widget, []);
  assert.deepEqual(overridden.warnings, [
    'rejected override slot: overrides.slots.panel: unsupported non-plain object (array subclass Cards); use plain arrays with elements only.',
    'rejected override slot: overrides.slots.widget: unsupported non-plain array with extra properties (render); use plain arrays with elements only.',
  ]);
  assert.equal(typeof subclass.render, 'function');
  const standardArray = createModRegistry();
  assert.deepEqual(standardArray.registerMod(mod('ok-array', { widget: ['a', () => 'b'] })), { ok: true, id: 'ok-array' });
});

test('invalid config overrides warn with key-specific retained-layer semantics', () => {
  const registry = createModRegistry();
  const preserved = registry.resolve({
    config: {
      ...structuredClone(DEFAULT_CONFIG), preset: 'side-panel', footerMode: 'replace',
      panel: { enabled: false, minColumns: 100 },
    },
    overrides: { footerMode: 'bogus', panel: { enabled: 'yes', minColumns: 80 } },
  });
  assert.equal(preserved.config.panel.enabled, true);
  assert.equal(preserved.config.panel.minColumns, 80);
  assert.equal(preserved.config.footerMode, 'replace');
  assert.deepEqual(preserved.warnings, [
    'overrides.footerMode must be one of native, replace; ignored, keeping "replace".',
    'overrides.panel.enabled must be a boolean; ignored, keeping true.',
  ]);

  const nonPlainPanel = registry.resolve({
    config: configWith('side-panel'),
    overrides: { panel: new Map() },
  });
  assert.equal(nonPlainPanel.config.panel.enabled, true);
  assert.equal(nonPlainPanel.config.panel.minColumns, 120);
  assert.deepEqual(nonPlainPanel.warnings, [
    'overrides.panel must be an object; ignored, keeping {"enabled":true,"minColumns":120}.',
  ]);

  const retained = registry.resolve({
    config: configWith('side-panel', { footerMode: 'replace', enabledMods: ['good-mod'], panel: { enabled: false, minColumns: 100 } }),
    overrides: { footerMode: 'bogus', enabledMods: ['!'], panel: { enabled: 'yes', minColumns: 20 } },
  });
  assert.deepEqual(retained.config.panel, { enabled: true, minColumns: 100 });
  assert.equal(retained.config.footerMode, 'replace');
  assert.deepEqual(retained.config.enabledMods, ['good-mod']);
  assert.deepEqual(retained.warnings, [
    'overrides.footerMode must be one of native, replace; ignored, keeping "replace".',
    'overrides.enabledMods[0] must match /^[a-z][a-z0-9-]{1,40}$/; ignored, keeping ["good-mod"].',
    'overrides.panel.enabled must be a boolean; ignored, keeping true.',
    'overrides.panel.minColumns must be an integer between 40 and 300; ignored, keeping 100.',
  ]);
});
