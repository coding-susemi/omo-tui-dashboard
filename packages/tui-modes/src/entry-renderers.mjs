import { createEntryRendererDispatch } from './renderers.mjs';
import {
  createTextComponent,
  fitWidth,
  sanitizeRenderText,
  sanitizeSingleLine,
  summarizeSafeData,
  wrapWidth,
} from './renderer-format.mjs';
import { createLocalTheme } from './theme-presets.mjs';

export const STATUS_ENTRY_TYPE = 'tui-modes:status';
export const NOTICE_ENTRY_TYPE = 'tui-modes:notice';

const VALID_TONES = new Set(['accent', 'warning', 'error', 'success', 'muted']);

export function isSameStatusEntry(previous, next) {
  if (!previous || !next) return false;
  if (previous.customType && next.customType && previous.customType !== next.customType) return false;
  return (previous.data?.key ?? previous.data?.id ?? 'default') === (next.data?.key ?? next.data?.id ?? 'default');
}

export function resolveModFor(getModRenderers, query) {
  if (typeof getModRenderers !== 'function') return null;
  const catalog = getModRenderers(query);
  if (!catalog) return null;
  if (typeof catalog === 'function' || typeof catalog.renderCall === 'function' ||
      typeof catalog.renderResult === 'function' || typeof catalog.render === 'function') return catalog;
  const slotKey = query.slot === 'entry' ? 'entryRenderer' : query.slot === 'message' ? 'messageRenderer' : 'toolRenderer';
  const slotBag = catalog[slotKey];
  if (!slotBag) return null;
  const source = slotBag.value ?? slotBag;
  const modId = slotBag.modId ?? slotBag.id ?? source?.modId ?? source?.id ?? 'mod';
  if (typeof source === 'function') return { modId, render: source, renderCall: source, renderResult: source };
  const key = query.toolName ?? query.customType;
  const matched = key && source?.[key] ? source[key] : source;
  if (!matched) return null;
  if (typeof matched === 'function') return { modId, render: matched, renderCall: matched, renderResult: matched };
  return typeof matched === 'object' ? { modId, ...matched } : null;
}

function makeDefaultEntryRenderer({ customType, defaultTone, getThemePreset, TextCtor }) {
  return (entry, options = {}, hostTheme) => {
    const data = entry?.data && typeof entry.data === 'object' ? entry.data : {};
    const title = sanitizeSingleLine(data.title ?? data.label ?? data.preset ?? '');
    const message = sanitizeSingleLine(data.message ?? data.summary ?? '');
    const toneRaw = sanitizeSingleLine(data.level ?? data.tone ?? defaultTone);
    const tone = VALID_TONES.has(toneRaw) ? toneRaw : defaultTone;
    const headline = [title, message].filter(Boolean).join(': ') || summarizeSafeData(data);
    const detailLines = [typeof data.detail === 'string' ? sanitizeRenderText(data.detail) : '', summarizeSafeData(data)].filter(Boolean);
    const pad = ' '.repeat(Number.isInteger(options?.outputPad) && options.outputPad > 0 ? options.outputPad : 0);
    const expanded = options?.expanded === true;
    let cache = null;
    return {
      invalidate() { cache = null; },
      render(width) {
        const theme = createLocalTheme(hostTheme, getThemePreset?.());
        const cols = Math.max(1, Math.floor(Number.isFinite(width) ? width : 80));
        if (cache && cache.cols === cols && cache.preset === theme.preset) return cache.lines;
        const inner = Math.max(1, cols - pad.length);
        const header = fitWidth(headline ? `[${customType}] ${headline}` : `[${customType}]`, inner);
        const lines = [pad + theme.bg('customMessageBg', theme.fg(tone, header))];
        if (expanded) {
          for (const raw of detailLines) for (const wrapped of wrapWidth(raw, inner)) lines.push(pad + theme.fg('dim', wrapped));
        }
        const rendered = typeof TextCtor === 'function' ? createTextComponent(lines.join('\n'), { TextCtor }).render(cols) : lines;
        cache = { cols, preset: theme.preset, lines: rendered };
        return rendered;
      },
    };
  };
}

export function registerOwnedEntryRenderers({ pi, getPreset, getRevision, getThemePreset, getModRenderers, onError, TextCtor }) {
  const entries = [];
  if (typeof pi?.registerEntryRenderer !== 'function') return entries;
  const getEntryTheme = hostTheme => createLocalTheme(hostTheme, getThemePreset?.());
  for (const [customType, defaultTone, options] of [
    [STATUS_ENTRY_TYPE, 'accent', { replaces: isSameStatusEntry }],
    [NOTICE_ENTRY_TYPE, 'warning', undefined],
  ]) {
    const dispatch = createEntryRendererDispatch({
      customType, getPreset, getRevision, onError, TextCtor,
      originalRender: makeDefaultEntryRenderer({ customType, defaultTone, getThemePreset, TextCtor }),
      getModRenderer: query => resolveModFor(getModRenderers, query),
    });
    const wrapped = (entry, opts, theme, ctx) => dispatch.render(entry, opts, getEntryTheme(theme), ctx);
    if (options) pi.registerEntryRenderer(customType, wrapped, options);
    else pi.registerEntryRenderer(customType, wrapped);
    entries.push(customType);
  }
  return entries;
}
