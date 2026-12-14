import { DEFAULT_CONFIG, validateConfig } from './config.mjs';
import { ADDITIVE_SLOTS, DEFAULT_PRESET, PRESETS, SLOTS } from './presets.mjs';
import { cloneSlotValue, isPlainObject, validateSlotValue } from './slot-values.mjs';

const MOD_ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const SLOT_SET = new Set(SLOTS);
const CONFIG_ROOT_KEYS = new Set(Object.keys(DEFAULT_CONFIG));

function mergePlain(target, patch) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(patch, key) || patch[key] === undefined) continue;
    const value = patch[key];
    if (isPlainObject(value) && isPlainObject(target[key])) mergePlain(target[key], value);
    else target[key] = cloneSlotValue(value);
  }
  return target;
}

function mergeConfig(target, patch, allowedKeys = CONFIG_ROOT_KEYS) {
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key) || patch[key] === undefined) continue;
    const value = patch[key];
    if (isPlainObject(value) && isPlainObject(target[key])) mergePlain(target[key], value);
    else target[key] = cloneSlotValue(value);
  }
  return target;
}

function applyExplicitConfig(effective, config) {
  for (const key of ['footerMode', 'builtinToolRenderers', 'themePreset', 'layoutPreset']) {
    if (config[key] !== DEFAULT_CONFIG[key]) effective[key] = config[key];
  }
  for (const key of Object.keys(DEFAULT_CONFIG.panel)) {
    if (config.panel[key] !== DEFAULT_CONFIG.panel[key]) effective.panel[key] = config.panel[key];
  }
  for (const key of Object.keys(DEFAULT_CONFIG.keybindings)) {
    if (config.keybindings[key] !== DEFAULT_CONFIG.keybindings[key]) effective.keybindings[key] = config.keybindings[key];
  }
}

function formatRetained(value) {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text;
}

function overrideWarning(warning, retained) {
  const unknown = /^unknown config key "([^"]+)" ignored\.$/.exec(warning);
  if (unknown !== null) return `overrides.${unknown[1]} is unknown; ignored.`;
  const separator = warning.indexOf('; ');
  const reason = separator === -1 ? warning.replace(/\.$/, '') : warning.slice(0, separator);
  return `overrides.${reason}; ignored, keeping ${formatRetained(retained)}.`;
}

function applyConfigOverrides(effective, overrides, warnings) {
  if (overrides === undefined) return;
  if (!isPlainObject(overrides)) {
    warnings.push('overrides must be a plain object; ignored.');
    return;
  }
  for (const key of Object.keys(overrides)) {
    if (key === 'slots') continue;
    if (key === 'version' || key === 'preset') {
      warnings.push(`overrides.${key} is ignored, keeping ${formatRetained(effective[key])}; set config.${key}.`);
      continue;
    }
    if (!CONFIG_ROOT_KEYS.has(key)) {
      warnings.push(`overrides.${key} is unknown; ignored.`);
      continue;
    }
    const value = overrides[key];
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(effective[key])) {
      for (const subkey of Object.keys(value)) {
        if (value[subkey] === undefined) continue;
        const checked = validateConfig({ [key]: { [subkey]: value[subkey] } });
        for (const warning of checked.warnings) warnings.push(overrideWarning(warning, effective[key][subkey]));
        if (checked.warnings.length === 0) effective[key][subkey] = checked.config[key][subkey];
      }
      continue;
    }
    const checked = validateConfig({ [key]: value });
    for (const warning of checked.warnings) warnings.push(overrideWarning(warning, effective[key]));
    if (checked.warnings.length === 0) effective[key] = checked.config[key];
  }
}

function validateModDescriptor(mod) {
  if (!isPlainObject(mod)) return { errors: ['mod must be a plain object.'] };
  const errors = [];
  if (typeof mod.id !== 'string' || !MOD_ID_PATTERN.test(mod.id)) {
    errors.push(`mod id must match ${MOD_ID_PATTERN}.`);
  }
  if (mod.apiVersion !== 1) errors.push('apiVersion must be 1.');
  let priority = 0;
  if (mod.priority !== undefined) {
    if (typeof mod.priority !== 'number' || !Number.isFinite(mod.priority)) errors.push('priority must be a finite number.');
    else priority = mod.priority;
  }
  if (mod.dispose !== undefined && typeof mod.dispose !== 'function') errors.push('dispose must be a function.');
  const slots = {};
  if (mod.slots !== undefined) {
    if (!isPlainObject(mod.slots)) {
      errors.push('slots must be a plain object.');
    } else {
      for (const key of Object.keys(mod.slots)) {
        if (!SLOT_SET.has(key)) errors.push(`unknown slot "${key}".`);
        else if (mod.slots[key] === undefined) errors.push(`slot "${key}" must have a value.`);
        else {
          const problem = validateSlotValue(mod.slots[key], `slot "${key}"`);
          if (problem !== null) errors.push(problem);
          else slots[key] = mod.slots[key];
        }
      }
    }
  }
  for (const key of Object.keys(mod)) {
    if (SLOT_SET.has(key)) errors.push(`slot "${key}" must be nested under slots.`);
  }
  if (errors.length > 0) return { errors };
  const normalized = { id: mod.id, apiVersion: 1, priority, slots };
  if (typeof mod.dispose === 'function') normalized.dispose = mod.dispose;
  return { mod: normalized };
}

function cloneMod(mod) {
  const copy = { id: mod.id, apiVersion: mod.apiVersion, priority: mod.priority, slots: cloneSlotValue(mod.slots) };
  if (typeof mod.dispose === 'function') copy.dispose = mod.dispose;
  return copy;
}

function compareMods(a, b) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
}

function makeEntry(slot, namespace, source, modId, priority, value) {
  return { slot, namespace, source, modId, priority, value: cloneSlotValue(value) };
}

function summarizeEntry(entry) {
  return { namespace: entry.namespace, source: entry.source, modId: entry.modId, priority: entry.priority };
}

export function createModRegistry() {
  const registered = new Map();

  function resolve(options = {}) {
    if (!isPlainObject(options)) options = {};
    const { config, mods, overrides } = options;
    const warningList = [];
    const rawConfig = config === undefined ? structuredClone(DEFAULT_CONFIG) : config;
    const validated = validateConfig(rawConfig);
    warningList.push(...validated.warnings);

    let presetName = validated.config.preset;
    if (!Object.hasOwn(PRESETS, presetName)) {
      warningList.push(`unknown preset "${presetName}"; using "${DEFAULT_PRESET}".`);
      presetName = DEFAULT_PRESET;
    }
    const preset = PRESETS[presetName];

    const effective = structuredClone(DEFAULT_CONFIG);
    mergeConfig(effective, preset.config);
    applyExplicitConfig(effective, validated.config);
    effective.preset = presetName;
    effective.enabledMods = [...validated.config.enabledMods];
    effective.trustedMods = [...validated.config.trustedMods];
    applyConfigOverrides(effective, overrides, warningList);

    const available = [];
    if (mods === undefined) {
      for (const mod of registered.values()) available.push(mod);
    } else if (!Array.isArray(mods)) {
      warningList.push('mods must be an array; ignored.');
    } else {
      const seenIds = new Set();
      for (const candidate of mods) {
        const checked = validateModDescriptor(candidate);
        if (checked.errors !== undefined) {
          warningList.push(`rejected mod: ${checked.errors.join(' ')}`);
        } else if (seenIds.has(checked.mod.id)) {
          warningList.push(`rejected duplicate mod "${checked.mod.id}".`);
        } else {
          seenIds.add(checked.mod.id);
          available.push(checked.mod);
        }
      }
    }
    const enabledIds = new Set(effective.enabledMods);
    const enabledMods = available.filter(mod => enabledIds.has(mod.id)).sort(compareMods);

    const entriesBySlot = Object.fromEntries(SLOTS.map(slot => [slot, []]));
    for (const [slot, value] of Object.entries(preset.slots)) {
      entriesBySlot[slot].push(makeEntry(slot, `preset:${presetName}`, 'preset', null, 0, value));
    }
    for (const mod of enabledMods) {
      for (const [slot, value] of Object.entries(mod.slots)) {
        entriesBySlot[slot].push(makeEntry(slot, `mod:${mod.id}`, 'mod', mod.id, mod.priority, value));
      }
    }
    if (isPlainObject(overrides) && overrides.slots !== undefined) {
      if (!isPlainObject(overrides.slots)) {
        warningList.push('overrides.slots must be a plain object; ignored.');
      } else {
        for (const slot of Object.keys(overrides.slots)) {
          if (!SLOT_SET.has(slot)) {
            warningList.push(`overrides.slots has unknown slot "${slot}" ignored.`);
            continue;
          }
          const value = overrides.slots[slot];
          if (value === undefined) continue;
          const problem = validateSlotValue(value, `overrides.slots.${slot}`);
          if (problem !== null) {
            warningList.push(`rejected override slot: ${problem}`);
            continue;
          }
          entriesBySlot[slot].push(makeEntry(slot, `override:${slot}`, 'override', null, 0, value));
        }
      }
    }

    const slots = {};
    const conflicts = [];
    for (const slot of SLOTS) {
      const entries = entriesBySlot[slot];
      if (ADDITIVE_SLOTS.includes(slot) || entries.length <= 1) {
        slots[slot] = entries;
        continue;
      }
      const winner = entries[entries.length - 1];
      const rejected = entries.slice(0, -1);
      slots[slot] = [winner];
      conflicts.push({
        slot,
        winner: summarizeEntry(winner),
        rejected: rejected.map(summarizeEntry),
        note: `${slot}: ${winner.namespace} wins over ${rejected.map(entry => entry.namespace).join(', ')}`,
      });
    }

    return { preset: presetName, config: effective, slots, conflicts, warnings: warningList };
  }

  return {
    registerMod(mod) {
      const checked = validateModDescriptor(mod);
      if (checked.errors !== undefined) return { ok: false, errors: checked.errors };
      if (registered.has(checked.mod.id)) {
        return { ok: false, errors: [`mod "${checked.mod.id}" is already registered.`] };
      }
      registered.set(checked.mod.id, cloneMod(checked.mod));
      return { ok: true, id: checked.mod.id };
    },
    unregisterMod(id) {
      if (typeof id !== 'string') return false;
      return registered.delete(id);
    },
    listMods() {
      return [...registered.values()].sort(compareMods).map(cloneMod);
    },
    resolve,
  };
}
