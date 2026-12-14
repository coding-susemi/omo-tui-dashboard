import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import {
  ADDITIVE_SLOTS, DEFAULT_PRESET, EXCLUSIVE_SLOTS, PRESETS, PRESET_NAMES, SLOTS, getPresetNames,
} from '../src/presets.mjs';
import { createModRegistry } from '../src/registry.mjs';

const configWith = (preset, extra = {}) => ({ ...structuredClone(DEFAULT_CONFIG), preset, ...extra });
const mod = (id, slots, extra = {}) => ({ id, apiVersion: 1, slots, ...extra });
const freezeDeep = value => {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};

test('preset catalog exposes six presets, eleven slots, and only side-panel enables the panel by default', () => {
  assert.deepEqual(getPresetNames(), ['minimal', 'compact', 'standard', 'dashboard-summary', 'overlay', 'side-panel']);
  getPresetNames().length = 0;
  assert.equal(getPresetNames().length, 6);
  assert.deepEqual(SLOTS, [
    'summary', 'widget', 'footer', 'status', 'panel', 'overlay',
    'toolRenderer', 'entryRenderer', 'messageRenderer', 'theme', 'layout',
  ]);
  assert.deepEqual(ADDITIVE_SLOTS, ['widget', 'status']);
  assert.deepEqual(EXCLUSIVE_SLOTS, SLOTS.filter(slot => !ADDITIVE_SLOTS.includes(slot)));
  assert.equal(DEFAULT_PRESET, 'standard');
  for (const name of PRESET_NAMES) {
    assert.equal(PRESETS[name].name, name);
    assert.equal(PRESETS[name].config.panel.enabled, name === 'side-panel', name);
    assert.equal(Object.hasOwn(PRESETS[name].slots, 'panel'), name === 'side-panel', name);
  }
  const summaryModes = { minimal: 'minimal', compact: 'compact', standard: 'standard', 'dashboard-summary': 'dashboard-summary', overlay: 'standard' };
  for (const [name, mode] of Object.entries(summaryModes)) assert.equal(PRESETS[name].slots.summary.mode, mode, name);
  assert.equal(PRESETS.overlay.slots.overlay.enabled, true);
  assert.equal(PRESETS['side-panel'].slots.panel.nonCapturing, true);
  assert.ok(Object.isFrozen(PRESETS) && Object.isFrozen(PRESETS.minimal.slots.summary));
});

test('registerMod rejects invalid descriptors and duplicates while keeping valid registered mods', () => {
  const registry = createModRegistry();
  const valid = mod('alpha-mod', { status: { text: 'alpha' } });
  assert.deepEqual(registry.registerMod(valid), { ok: true, id: 'alpha-mod' });
  assert.deepEqual(registry.registerMod(valid), { ok: false, errors: ['mod "alpha-mod" is already registered.'] });
  const invalid = [
    [{ ...valid, id: 'alpha-two', apiVersion: 2 }, /apiVersion must be 1/],
    [mod('Bad', {}), /mod id must match/],
    [mod('a', {}), /mod id must match/],
    [null, /plain object/],
    [mod('beta-mod', { unknownSlot: 1 }), /unknown slot/],
    [{ ...mod('beta-mod', {}), panel: 1 }, /slot "panel" must be nested under slots/],
    [mod('beta-mod', { status: undefined }), /slot "status" must have a value/],
    [mod('beta-mod', { status: 1 }, { dispose: true }), /dispose must be a function/],
    [mod('beta-mod', { status: 1 }, { priority: Number.NaN }), /priority must be a finite number/],
  ];
  for (const [descriptor, pattern] of invalid) {
    const result = registry.registerMod(descriptor);
    assert.equal(result.ok, false, String(pattern));
    assert.equal(result.errors.length, 1, String(pattern));
    assert.match(result.errors[0], pattern);
  }
  assert.deepEqual(registry.listMods().map(item => item.id), ['alpha-mod']);
});

test('listMods is sorted and cloned, and unregisterMod removes only the requested id', () => {
  const registry = createModRegistry();
  registry.registerMod(mod('beta', { status: 2 }, { priority: 5 }));
  registry.registerMod(mod('alpha', { status: 1 }, { priority: 1 }));
  registry.registerMod(mod('gamma', { status: 3 }, { priority: 5 }));
  const listed = registry.listMods();
  assert.deepEqual(listed.map(item => item.id), ['alpha', 'beta', 'gamma']);
  listed[0].slots.status = 999;
  assert.equal(registry.listMods()[0].slots.status, 1);
  assert.equal(registry.unregisterMod('beta'), true);
  assert.equal(registry.unregisterMod('beta'), false);
  assert.equal(registry.unregisterMod(42), false);
  assert.deepEqual(registry.listMods().map(item => item.id), ['alpha', 'gamma']);
});

test('resolve applies the selected preset over defaults without DEFAULT_CONFIG masking side-panel', () => {
  const registry = createModRegistry();
  const standard = registry.resolve({ config: structuredClone(DEFAULT_CONFIG) });
  assert.equal(standard.preset, 'standard');
  assert.deepEqual(standard.config, DEFAULT_CONFIG);
  assert.equal(standard.slots.summary[0].namespace, 'preset:standard');
  assert.equal(standard.slots.summary[0].value.mode, 'standard');

  const sideConfig = { ...structuredClone(DEFAULT_CONFIG), preset: 'side-panel' };
  assert.equal(sideConfig.panel.enabled, false);
  const side = registry.resolve({ config: sideConfig });
  assert.equal(side.preset, 'side-panel');
  assert.equal(side.config.panel.enabled, true);
  assert.equal(side.config.panel.minColumns, 120);
  assert.equal(side.slots.panel[0].namespace, 'preset:side-panel');
  assert.equal(side.slots.panel[0].value.nonCapturing, true);

  const overlay = registry.resolve({ config: configWith('overlay') });
  assert.equal(overlay.config.panel.enabled, false);
  assert.equal(overlay.slots.overlay[0].value.enabled, true);

  const explicit = registry.resolve({
    config: { ...structuredClone(DEFAULT_CONFIG), preset: 'side-panel', footerMode: 'replace', panel: { enabled: false, minColumns: 90 }, themePreset: 'oled' },
  });
  assert.equal(explicit.config.panel.enabled, true);
  assert.equal(explicit.config.panel.minColumns, 90);
  assert.equal(explicit.config.footerMode, 'replace');
  assert.equal(explicit.config.themePreset, 'oled');

  const unknown = registry.resolve({ config: configWith('custom-mode') });
  assert.equal(unknown.preset, 'standard');
  assert.ok(unknown.warnings.some(warning => /unknown preset/.test(warning)));
});

test('resolve applies explicit overrides last, including values matching DEFAULT_CONFIG', () => {
  const registry = createModRegistry();
  const result = registry.resolve({
    config: configWith('side-panel'),
    overrides: {
      panel: { enabled: false, minColumns: 80 },
      footerMode: 'replace',
      themePreset: 'oled',
      slots: { summary: { mode: 'override-summary' }, widget: { card: 'override-card' } },
    },
  });
  assert.equal(result.config.panel.enabled, false);
  assert.equal(result.config.panel.minColumns, 80);
  assert.equal(result.config.footerMode, 'replace');
  assert.equal(result.config.themePreset, 'oled');
  assert.deepEqual(result.slots.summary.map(entry => entry.namespace), ['override:summary']);
  const summaryConflict = result.conflicts.find(conflict => conflict.slot === 'summary');
  assert.deepEqual(summaryConflict.rejected.map(item => item.namespace), ['preset:side-panel']);
  assert.deepEqual(result.slots.widget.map(entry => entry.namespace), ['override:widget']);

  const invalid = registry.resolve({
    config: structuredClone(DEFAULT_CONFIG),
    overrides: { slots: { bogus: 1 }, panel: { enabled: 'yes' } },
  });
  assert.ok(invalid.warnings.some(warning => /unknown slot "bogus"/.test(warning)));
  assert.ok(invalid.warnings.some(warning => /panel\.enabled must be a boolean/.test(warning)));
  assert.equal(invalid.config.panel.enabled, false);
  assert.equal(registry.resolve({ config: structuredClone(DEFAULT_CONFIG), overrides: 'bad' }).warnings.length, 1);
});

test('resolve composes additive slots from enabled mods in deterministic (priority,id) order', () => {
  const hook = () => 'status';
  const buildMods = () => [
    mod('zeta', { status: { label: 'zeta', hook }, widget: { name: 'z' } }, { priority: 1 }),
    mod('beta', { status: { label: 'beta', hook }, widget: { name: 'b' } }, { priority: 5 }),
    mod('aardvark', { status: { label: 'aardvark', hook }, widget: { name: 'a' } }, { priority: 5 }),
    mod('alpha', { status: { label: 'alpha', hook }, widget: { name: 'al' } }, { priority: 10 }),
    mod('disabled', { status: { label: 'disabled', hook }, widget: { name: 'd' } }, { priority: 0 }),
  ];
  const config = { ...structuredClone(DEFAULT_CONFIG), enabledMods: ['zeta', 'beta', 'aardvark', 'alpha'] };
  const forward = createModRegistry();
  for (const descriptor of buildMods()) forward.registerMod(descriptor);
  const reversed = createModRegistry();
  for (const descriptor of buildMods().reverse()) reversed.registerMod(descriptor);
  const expected = ['mod:zeta', 'mod:aardvark', 'mod:beta', 'mod:alpha'];
  const first = forward.resolve({ config });
  const second = reversed.resolve({ config });
  assert.deepEqual(first, second);
  assert.deepEqual(first.slots.status.map(entry => entry.namespace), expected);
  assert.deepEqual(first.slots.widget.map(entry => entry.namespace), expected);
  assert.deepEqual(first.slots.status.map(entry => entry.value.label), ['zeta', 'aardvark', 'beta', 'alpha']);
  assert.equal(first.conflicts.length, 0);
  assert.equal(first.slots.status[0].value.hook, hook);
});

test('exclusive slots pick one deterministic winner and record a conflict note', () => {
  const alpha = mod('alpha', { panel: { owner: 'alpha' } }, { priority: 5 });
  const beta = mod('beta', { panel: { owner: 'beta' } }, { priority: 5 });
  const config = { ...structuredClone(DEFAULT_CONFIG), enabledMods: ['alpha', 'beta'] };
  const registry = createModRegistry();
  registry.registerMod(alpha);
  registry.registerMod(beta);
  const first = registry.resolve({ config });
  const reverse = createModRegistry();
  reverse.registerMod(beta);
  reverse.registerMod(alpha);
  const second = reverse.resolve({ config });
  assert.deepEqual(first, second);
  assert.deepEqual(first.slots.panel.map(entry => entry.namespace), ['mod:beta']);
  assert.deepEqual(first.slots.panel[0].value, { owner: 'beta' });
  assert.equal(first.conflicts.length, 1);
  assert.equal(first.conflicts[0].slot, 'panel');
  assert.equal(first.conflicts[0].winner.namespace, 'mod:beta');
  assert.deepEqual(first.conflicts[0].rejected.map(item => item.namespace), ['mod:alpha']);
  assert.match(first.conflicts[0].note, /panel: mod:beta wins over mod:alpha/);

  const priorities = createModRegistry();
  priorities.registerMod(mod('alpha', { panel: 'low' }, { priority: 1 }));
  priorities.registerMod(mod('beta', { panel: 'high' }, { priority: 2 }));
  priorities.registerMod(mod('gamma', { panel: 'high' }, { priority: 2 }));
  const high = priorities.resolve({ config: { ...structuredClone(DEFAULT_CONFIG), enabledMods: ['alpha', 'beta', 'gamma'] } });
  assert.equal(high.slots.panel[0].namespace, 'mod:gamma');
  assert.deepEqual(high.conflicts[0].rejected.map(item => item.namespace), ['mod:alpha', 'mod:beta']);
  assert.match(high.conflicts[0].note, /mod:gamma wins over mod:alpha, mod:beta/);

  const side = createModRegistry();
  side.registerMod(mod('adder', { panel: 'override' }));
  const overPreset = side.resolve({ config: configWith('side-panel', { enabledMods: ['adder'] }) });
  assert.equal(overPreset.slots.panel[0].namespace, 'mod:adder');
  assert.deepEqual(overPreset.conflicts.find(item => item.slot === 'panel').rejected.map(item => item.namespace), ['preset:side-panel']);
});

test('resolve validates ad-hoc mods, keeps valid siblings, and warns on invalid or duplicate entries', () => {
  const registry = createModRegistry();
  const valid = mod('valid-one', { status: 'one' });
  const second = mod('valid-two', { status: 'two' });
  const config = configWith('standard', { enabledMods: ['valid-one', 'valid-two'] });
  const result = registry.resolve({
    config,
    mods: [valid, { id: 'bad-version', apiVersion: 2, slots: { status: 'x' } }, valid, second],
  });
  assert.deepEqual(result.slots.status.map(entry => entry.namespace), ['mod:valid-one', 'mod:valid-two']);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /apiVersion must be 1/);
  assert.match(result.warnings[1], /duplicate mod "valid-one"/);
  assert.deepEqual(registry.listMods(), []);
  const unregistered = registry.resolve({ config, mods: [second] });
  assert.deepEqual(unregistered.slots.status.map(entry => entry.namespace), ['mod:valid-two']);
  const ignored = registry.resolve({ config, mods: 'not-an-array' });
  assert.deepEqual(ignored.slots.status, []);
  assert.ok(ignored.warnings.some(warning => /mods must be an array/.test(warning)));
});

test('resolve does not mutate frozen inputs and clones data while preserving callable hooks', () => {
  const hook = () => 'rendered';
  const nestedHook = function render() { return 'nested'; };
  const descriptor = freezeDeep(mod('alpha', { status: hook, widget: { render: nestedHook, meta: { label: 'alpha' } } }));
  const config = freezeDeep(configWith('side-panel', { enabledMods: ['alpha'] }));
  const overrides = freezeDeep({ panel: { minColumns: 70 }, slots: { summary: { mode: 'direct' } } });
  const before = JSON.stringify({ descriptor, config, overrides });
  const registry = createModRegistry();
  assert.deepEqual(registry.registerMod(descriptor), { ok: true, id: 'alpha' });
  const resolved = registry.resolve({ config, overrides });
  assert.equal(JSON.stringify({ descriptor, config, overrides }), before);
  assert.equal(resolved.slots.status[0].value, hook);
  assert.equal(resolved.slots.widget[0].value.render, nestedHook);
  assert.deepEqual(structuredClone(resolved.config), resolved.config);
  assert.notEqual(resolved.slots.widget[0].value, descriptor.slots.widget);
  assert.equal(resolved.slots.widget[0].value.meta.label, 'alpha');
  assert.equal(resolved.config.panel.enabled, true);
  assert.equal(resolved.config.panel.minColumns, 70);
  resolved.config.panel.enabled = false;
  resolved.slots.widget[0].value.meta.label = 'changed';
  const again = registry.resolve({ config, overrides });
  assert.equal(again.config.panel.enabled, true);
  assert.equal(again.slots.widget[0].value.meta.label, 'alpha');

  const mutable = mod('mutable-mod', { widget: { meta: { label: 'initial' } } });
  registry.registerMod(mutable);
  mutable.slots.widget.meta.label = 'changed-later';
  const snap = registry.resolve({ config: configWith('standard', { enabledMods: ['mutable-mod'] }) });
  assert.equal(snap.slots.widget[0].value.meta.label, 'initial');
});

test('descriptor and slot data cannot pollute object prototypes', () => {
  const registry = createModRegistry();
  const raw = JSON.parse('{"id":"proto-mod","apiVersion":1,"__proto__":{"polluted":true},"slots":{"status":{"label":"safe","__proto__":{"polluted":true}}}}');
  assert.deepEqual(registry.registerMod(raw), { ok: true, id: 'proto-mod' });
  const resolved = registry.resolve({ config: configWith('standard', { enabledMods: ['proto-mod'] }) });
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(resolved.slots.status[0].value.polluted, undefined);
  assert.equal(resolved.slots.status[0].value.label, 'safe');
});
