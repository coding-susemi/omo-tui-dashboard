import { existsSync } from 'node:fs';
import { readFile as readFileDefault, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const CONFIG_VERSION = 1;

export const RESERVED_SHORTCUTS = Object.freeze([
  'ctrl+o', 'ctrl+shift+d', 'shift+ctrl+d', 'alt+d', 'alt+p', 'ctrl+shift+p',
  'alt+up', 'alt+down', 'alt+left', 'alt+right', 'alt+a', 'alt+q', 'alt+v',
  'alt+b', 'alt+f', 'alt+y', 'alt+enter', 'alt+backspace', 'alt+delete',
]);

export const DEFAULT_CONFIG = deepFreeze({
  version: CONFIG_VERSION,
  preset: 'standard',
  enabledMods: [],
  trustedMods: [],
  builtinToolRenderers: 'off',
  footerMode: 'native',
  panel: { enabled: false, minColumns: 120 },
  themePreset: 'default',
  layoutPreset: 'default',
  keybindings: { cycle: 'alt+m', overlay: 'alt+g', panel: 'alt+o' },
});

const ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const RENDERER_MODES = new Set(['off', 'standard', 'minimal', 'compact', 'verbose']);
const FOOTER_MODES = new Set(['native', 'replace']);
const ROOT_KEYS = new Set(Object.keys(DEFAULT_CONFIG));
const PANEL_KEYS = new Set(Object.keys(DEFAULT_CONFIG.panel));
const KEYBINDING_KEYS = new Set(Object.keys(DEFAULT_CONFIG.keybindings));
const RESERVED_NORMALIZED = new Set(RESERVED_SHORTCUTS.map(normalizeShortcut));

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeShortcut(value) {
  const parts = value.trim().toLowerCase().split('+').map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  const key = parts[parts.length - 1];
  return [...parts.slice(0, -1).sort(), key].join('+');
}

function parseJsonText(text) {
  try {
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    return { ok: true, value: JSON.parse(source) };
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, message: error.message };
    throw error;
  }
}

async function tryReadText(readFile, path) {
  try {
    const value = await readFile(path, 'utf8');
    return { text: value == null ? null : String(value) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { text: null };
    return { text: null, error };
  }
}

async function canonicalPath(target) {
  const resolved = resolve(target);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function readTrustStore(readFile, agentDir) {
  const read = await tryReadText(readFile, join(resolve(agentDir), 'trust.json'));
  if (read.error !== undefined) return { ok: false };
  if (read.text === null) return { ok: true, entries: {} };
  const parsed = parseJsonText(read.text);
  if (!parsed.ok || !isPlainObject(parsed.value)) return { ok: false };
  for (const decision of Object.values(parsed.value)) {
    if (decision !== true && decision !== false && decision !== null) return { ok: false };
  }
  return { ok: true, entries: parsed.value };
}

async function readDefaultProjectTrust(readFile, agentDir) {
  const read = await tryReadText(readFile, join(resolve(agentDir), 'settings.json'));
  if (read.error !== undefined || read.text === null) return false;
  const parsed = parseJsonText(read.text);
  if (!parsed.ok || !isPlainObject(parsed.value)) return false;
  return parsed.value.defaultProjectTrust === 'always';
}

export async function resolveProjectTrust({ ctx, agentDir, cwd, readFile = readFileDefault } = {}) {
  if (typeof ctx?.isProjectTrusted === 'function') {
    try {
      return (await ctx.isProjectTrusted()) === true;
    } catch {
      return false;
    }
  }
  if (typeof cwd !== 'string' || cwd.length === 0) return false;
  if (typeof agentDir !== 'string' || agentDir.length === 0) return false;
  const store = await readTrustStore(readFile, agentDir);
  if (!store.ok) return false;
  const key = await canonicalPath(cwd);
  for (let current = key; ; current = dirname(current)) {
    if (Object.hasOwn(store.entries, current)) {
      const decision = store.entries[current];
      if (decision === true) return true;
      if (decision === false) return false;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
  }
  return readDefaultProjectTrust(readFile, agentDir);
}

function configCandidates({ agentDir, cwd, projectTrusted }) {
  const candidates = [];
  if (typeof agentDir === 'string' && agentDir.length > 0) {
    candidates.push({ path: join(resolve(agentDir), 'tui-modes.json'), source: 'agent' });
  }
  if (projectTrusted === true && typeof cwd === 'string' && cwd.length > 0) {
    candidates.push({ path: join(resolve(cwd), '.omo', 'tui-modes.json'), source: 'project' });
  }
  return candidates;
}

export function resolveConfigPath({ agentDir, cwd, projectTrusted = false, exists = existsSync } = {}) {
  const candidates = configCandidates({ agentDir, cwd, projectTrusted });
  const found = candidates.find(candidate => exists(candidate.path));
  if (found !== undefined) return found;
  return { path: configCandidates({ agentDir, cwd, projectTrusted: false })[0]?.path ?? null, source: 'default' };
}

export function validateConfig(raw) {
  const warnings = [];
  const config = structuredClone(DEFAULT_CONFIG);
  if (!isPlainObject(raw)) {
    warnings.push('tui-modes config must be a JSON object; using defaults.');
    return { config, warnings, valid: false };
  }
  for (const key of Object.keys(raw)) {
    if (!ROOT_KEYS.has(key)) warnings.push(`unknown config key "${key}" ignored.`);
  }
  if (raw.version !== undefined && raw.version !== CONFIG_VERSION) {
    warnings.push(`version must be ${CONFIG_VERSION}; using ${CONFIG_VERSION}.`);
  }
  const checkId = (field, value, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value === 'string' && ID_PATTERN.test(value)) return value;
    warnings.push(`${field} must match ${ID_PATTERN}; using "${fallback}".`);
    return fallback;
  };
  const checkIdArray = (field, value, fallback) => {
    if (value === undefined) return [...fallback];
    if (!Array.isArray(value)) {
      warnings.push(`${field} must be an array of ids; using [].`);
      return [...fallback];
    }
    const ids = [];
    value.forEach((entry, index) => {
      if (typeof entry !== 'string' || !ID_PATTERN.test(entry)) {
        warnings.push(`${field}[${index}] must match ${ID_PATTERN}; ignored.`);
      } else if (ids.includes(entry)) {
        warnings.push(`${field}[${index}] duplicates "${entry}"; ignored.`);
      } else {
        ids.push(entry);
      }
    });
    return ids;
  };
  const checkEnum = (field, value, allowed, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value === 'string' && allowed.has(value)) return value;
    warnings.push(`${field} must be one of ${[...allowed].join(', ')}; using "${fallback}".`);
    return fallback;
  };
  config.preset = checkId('preset', raw.preset, config.preset);
  config.enabledMods = checkIdArray('enabledMods', raw.enabledMods, config.enabledMods);
  config.trustedMods = checkIdArray('trustedMods', raw.trustedMods, config.trustedMods);
  config.builtinToolRenderers = checkEnum('builtinToolRenderers', raw.builtinToolRenderers, RENDERER_MODES, config.builtinToolRenderers);
  config.footerMode = checkEnum('footerMode', raw.footerMode, FOOTER_MODES, config.footerMode);
  config.themePreset = checkId('themePreset', raw.themePreset, config.themePreset);
  config.layoutPreset = checkId('layoutPreset', raw.layoutPreset, config.layoutPreset);
  if (raw.panel !== undefined) {
    if (!isPlainObject(raw.panel)) {
      warnings.push('panel must be an object; using defaults.');
    } else {
      for (const key of Object.keys(raw.panel)) {
        if (!PANEL_KEYS.has(key)) warnings.push(`unknown config key "panel.${key}" ignored.`);
      }
      if (raw.panel.enabled !== undefined) {
        if (typeof raw.panel.enabled === 'boolean') config.panel.enabled = raw.panel.enabled;
        else warnings.push(`panel.enabled must be a boolean; using ${config.panel.enabled}.`);
      }
      if (raw.panel.minColumns !== undefined) {
        const value = raw.panel.minColumns;
        if (Number.isInteger(value) && value >= 40 && value <= 300) config.panel.minColumns = value;
        else warnings.push(`panel.minColumns must be an integer between 40 and 300; using ${config.panel.minColumns}.`);
      }
    }
  }
  if (raw.keybindings !== undefined) {
    if (!isPlainObject(raw.keybindings)) {
      warnings.push('keybindings must be an object; using defaults.');
    } else {
      for (const key of Object.keys(raw.keybindings)) {
        if (!KEYBINDING_KEYS.has(key)) warnings.push(`unknown config key "keybindings.${key}" ignored.`);
      }
      for (const key of KEYBINDING_KEYS) {
        const value = raw.keybindings[key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || value.trim() === '') {
          warnings.push(`keybindings.${key} must be a non-empty shortcut string; using "${config.keybindings[key]}".`);
        } else if (RESERVED_NORMALIZED.has(normalizeShortcut(value))) {
          warnings.push(`keybindings.${key} cannot use reserved shortcut "${value}"; using "${config.keybindings[key]}".`);
        } else {
          config.keybindings[key] = value.trim();
        }
      }
    }
  }
  return { config, warnings, valid: warnings.length === 0 };
}

export async function loadConfig({ agentDir, cwd, readFile = readFileDefault, projectTrusted } = {}) {
  const trusted = typeof projectTrusted === 'boolean'
    ? projectTrusted === true
    : await resolveProjectTrust({ agentDir, cwd, readFile });
  const candidates = configCandidates({ agentDir, cwd, projectTrusted: trusted });
  for (const candidate of candidates) {
    const read = await tryReadText(readFile, candidate.path);
    if (read.text === null && read.error === undefined) continue;
    if (read.error !== undefined) {
      const message = read.error instanceof Error ? read.error.message : String(read.error);
      return { config: structuredClone(DEFAULT_CONFIG), source: candidate.path, warnings: [`could not read ${candidate.path}: ${message}`], valid: false };
    }
    const parsed = parseJsonText(read.text);
    if (!parsed.ok) {
      return { config: structuredClone(DEFAULT_CONFIG), source: candidate.path, warnings: [`invalid JSON in ${candidate.path}: ${parsed.message}`], valid: false };
    }
    const result = validateConfig(parsed.value);
    return { config: result.config, source: candidate.path, warnings: result.warnings, valid: result.valid };
  }
  return { config: structuredClone(DEFAULT_CONFIG), source: 'default', warnings: [], valid: true };
}
