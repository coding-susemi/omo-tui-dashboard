import { sanitizeSingleLine } from './renderer-format.mjs';

export const THEME_PRESET_NAMES = Object.freeze(['default', 'high-contrast', 'muted', 'oled']);
export const LAYOUT_PRESET_NAMES = Object.freeze(['cozy', 'compact', 'roomy']);

const THEME_PRESET_SET = new Set(THEME_PRESET_NAMES);
const LAYOUT_PRESET_SET = new Set(LAYOUT_PRESET_NAMES);
const OLED_BG_SGR = '\x1b[48;2;0;0;0m';
const OLED_FG_SGR = Object.freeze({
  text: '\x1b[38;2;242;245;248m', accent: '\x1b[38;2;125;211;252m',
  muted: '\x1b[38;2;148;163;184m', dim: '\x1b[38;2;113;128;150m',
  success: '\x1b[38;2;110;231;183m', error: '\x1b[38;2;252;165;165m',
  warning: '\x1b[38;2;253;224;71m', border: '\x1b[38;2;71;85;105m',
  borderAccent: '\x1b[38;2;125;211;252m', borderMuted: '\x1b[38;2;51;65;85m',
  toolTitle: '\x1b[38;2;186;230;253m', toolOutput: '\x1b[38;2;226;232;240m',
  customMessageText: '\x1b[38;2;242;245;248m', customMessageLabel: '\x1b[38;2;125;211;252m',
});

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const THEME_PRESETS = deepFreeze({
  default: { name: 'default', appearance: null, trueBlackBg: false, fgMap: {}, bgMap: {}, boldTokens: [] },
  'high-contrast': {
    name: 'high-contrast', appearance: null, trueBlackBg: false,
    fgMap: { muted: 'text', dim: 'text', border: 'borderAccent', borderMuted: 'borderAccent' },
    bgMap: {},
    boldTokens: ['accent', 'toolTitle', 'mdHeading', 'success', 'error', 'warning', 'borderAccent', 'customMessageLabel'],
  },
  muted: {
    name: 'muted', appearance: null, trueBlackBg: false,
    fgMap: { accent: 'muted', toolTitle: 'muted', borderAccent: 'borderMuted', border: 'borderMuted', success: 'muted', warning: 'dim', customMessageLabel: 'muted' },
    bgMap: {}, boldTokens: [],
  },
  oled: {
    name: 'oled', appearance: 'dark', trueBlackBg: true,
    fgMap: { border: 'borderMuted', muted: 'dim' },
    bgMap: {}, boldTokens: ['accent', 'toolTitle', 'customMessageLabel'],
  },
});

export const LAYOUT_PRESETS = deepFreeze({
  cozy: { name: 'cozy', paddingX: 1, paddingY: 0, gap: 2, maxSummaryLines: 4, panelPaddingX: 1 },
  compact: { name: 'compact', paddingX: 0, paddingY: 0, gap: 1, maxSummaryLines: 2, panelPaddingX: 0 },
  roomy: { name: 'roomy', paddingX: 2, paddingY: 1, gap: 3, maxSummaryLines: 6, panelPaddingX: 2 },
});

const BOLD_SETS = Object.fromEntries(THEME_PRESET_NAMES.map(name => [name, new Set(THEME_PRESETS[name].boldTokens)]));
export const isKnownThemePreset = name => typeof name === 'string' && THEME_PRESET_SET.has(name);
export const isKnownLayoutPreset = name => typeof name === 'string' && LAYOUT_PRESET_SET.has(name);

export function resolveThemePreset(name) {
  if (typeof name !== 'string') return 'default';
  const normalized = name.trim().toLowerCase();
  return THEME_PRESET_SET.has(normalized) ? normalized : 'default';
}

export function resolveLayoutPreset(name) {
  if (typeof name === 'string') {
    const normalized = name.trim().toLowerCase();
    if (normalized === 'default') return LAYOUT_PRESETS.cozy;
    if (LAYOUT_PRESET_SET.has(normalized)) return LAYOUT_PRESETS[normalized];
  }
  return LAYOUT_PRESETS.cozy;
}

const applyBold = (baseTheme, text) => (typeof baseTheme?.bold === 'function' ? baseTheme.bold(text) : `\x1b[1m${text}\x1b[22m`);

function tryModStyle(fn, ...args) {
  if (typeof fn !== 'function') return null;
  try {
    const result = fn(...args);
    return typeof result === 'string' ? result : null;
  } catch { return null; }
}

export function createLocalTheme(baseTheme, presetName = 'default', modOverride = null) {
  const effectiveName = resolveThemePreset(typeof modOverride === 'string' ? modOverride : presetName);
  const spec = THEME_PRESETS[effectiveName];
  const boldSet = BOLD_SETS[effectiveName];
  const modObj = modOverride !== null && typeof modOverride === 'object' ? modOverride : null;
  const modTokens = modObj?.tokens !== null && typeof modObj?.tokens === 'object' ? modObj.tokens : null;
  const hasBaseFg = typeof baseTheme?.fg === 'function';
  const hasBaseBg = typeof baseTheme?.bg === 'function';
  const appearance = spec.appearance ?? (baseTheme?.appearance === 'light' ? 'light' : 'dark');
  const colors = baseTheme?.colors !== null && typeof baseTheme?.colors === 'object'
    ? Object.freeze({ ...baseTheme.colors })
    : Object.freeze({});

  function fg(token, text) {
    const raw = String(text ?? '');
    const key = sanitizeSingleLine(token) || 'text';
    const fromMod = tryModStyle(modObj?.fg, key, raw, baseTheme);
    if (fromMod !== null) return fromMod;
    const mapped = (typeof modTokens?.[key] === 'string' ? modTokens[key] : null) ?? spec.fgMap[key] ?? key;
    if (effectiveName === 'oled') {
      const colored = `${OLED_FG_SGR[mapped] ?? OLED_FG_SGR[key] ?? OLED_FG_SGR.text}${raw}\x1b[39m`;
      return boldSet.has(key) ? applyBold(baseTheme, colored) : colored;
    }
    if (effectiveName === 'high-contrast') {
      const colored = hasBaseFg ? baseTheme.fg(mapped, raw) : raw;
      return boldSet.has(key) ? applyBold(baseTheme, colored) : colored;
    }
    if (effectiveName === 'muted') return hasBaseFg ? baseTheme.fg(mapped, raw) : `\x1b[2m${raw}\x1b[22m`;
    return hasBaseFg ? baseTheme.fg(mapped, raw) : raw;
  }

  function bg(token, text) {
    const raw = String(text ?? '');
    const key = sanitizeSingleLine(token) || 'customMessageBg';
    const fromMod = tryModStyle(modObj?.bg, key, raw, baseTheme);
    if (fromMod !== null) return fromMod;
    if (spec.trueBlackBg) return `${OLED_BG_SGR}${raw}\x1b[49m`;
    return hasBaseBg ? baseTheme.bg(spec.bgMap[key] ?? key, raw) : raw;
  }

  const bold = text => applyBold(baseTheme, String(text ?? ''));
  const italic = text => (typeof baseTheme?.italic === 'function' ? baseTheme.italic(String(text ?? '')) : `\x1b[3m${String(text ?? '')}\x1b[23m`);
  const underline = text => (typeof baseTheme?.underline === 'function' ? baseTheme.underline(String(text ?? '')) : `\x1b[4m${String(text ?? '')}\x1b[24m`);
  const strikethrough = text => (typeof baseTheme?.strikethrough === 'function' ? baseTheme.strikethrough(String(text ?? '')) : `\x1b[9m${String(text ?? '')}\x1b[29m`);

  function style(text, options = {}) {
    let out = String(text ?? '');
    if (options === null || typeof options !== 'object') return out;
    if (typeof options.fg === 'string') out = fg(options.fg, out);
    if (typeof options.bg === 'string') out = bg(options.bg, out);
    if (options.bold) out = bold(out);
    if (options.italic) out = italic(out);
    if (options.underline) out = underline(out);
    if (options.strikethrough) out = strikethrough(out);
    return out;
  }

  return Object.freeze({
    preset: effectiveName, palette: spec, appearance, colors, fg, bg, bold, italic, underline, strikethrough, style,
  });
}

export function createDynamicLocalTheme({ getBaseTheme, getThemePreset, getModTheme } = {}) {
  let cachedBase, cachedPreset, cachedMod, cachedTheme = createLocalTheme(undefined, 'default');
  function current() {
    const base = typeof getBaseTheme === 'function' ? getBaseTheme() : undefined;
    const preset = typeof getThemePreset === 'function' ? getThemePreset() : 'default';
    const mod = typeof getModTheme === 'function' ? getModTheme() : null;
    if (base !== cachedBase || preset !== cachedPreset || mod !== cachedMod) {
      cachedBase = base; cachedPreset = preset; cachedMod = mod;
      cachedTheme = createLocalTheme(base, preset, mod);
    }
    return cachedTheme;
  }
  return Object.freeze({
    get preset() { return current().preset; },
    get palette() { return current().palette; },
    get appearance() { return current().appearance; },
    get colors() { return current().colors; },
    fg: (token, text) => current().fg(token, text),
    bg: (token, text) => current().bg(token, text),
    bold: text => current().bold(text),
    italic: text => current().italic(text),
    underline: text => current().underline(text),
    strikethrough: text => current().strikethrough(text),
    style: (text, options) => current().style(text, options),
  });
}
