import { stripVTControlCharacters } from 'node:util';
import { isPlainObject } from './slot-values.mjs';

export const TOOL_RENDER_PRESETS = Object.freeze(['standard', 'minimal', 'compact', 'verbose']);
export const BUILTIN_TOOL_NAMES = Object.freeze(['read', 'bash', 'edit', 'write', 'find', 'grep', 'ls', 'powershell']);

const PRESET_SET = new Set(TOOL_RENDER_PRESETS);
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const CONTROL_AND_BIDI = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const DATA_URI_B64 = /data:[a-z0-9.+/-]+;base64,[A-Za-z0-9+/=\r\n]+/gi;
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const BEARER_TOKEN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const KNOWN_SECRET_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/g;
const QUOTED_SECRET_KV = /(["']?)\b(authorization|cookie|set-cookie|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|token)\1\s*([:=])\s*(["'])(?:\\.|[^"'\\\r\n])+\4/gi;
const UNQUOTED_SECRET_KV = /\b(authorization|cookie|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|token)\s*([:=])\s*[^\s"',;{}[\]]{4,}/gi;
const LONG_BASE64_TOKEN = /(?<![A-Za-z0-9_.-])[A-Za-z0-9+/]{64,}={0,2}(?![A-Za-z0-9_.-])/g;
const PRIVATE_KEY_NAMES = /^(authorization|auth|cookie|set-cookie|token|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|passwd|private[_-]?key|credentials?|raw|data|base64|buffer)$/i;
export const PARTIAL_VERBS = Object.freeze({ read: 'Reading...', bash: 'Running...', powershell: 'Running...', edit: 'Editing...', write: 'Writing...', find: 'Finding...', grep: 'Searching...', ls: 'Listing...' });

export const isKnownPreset = preset => typeof preset === 'string' && PRESET_SET.has(preset);
export const isComponent = value => value !== null && typeof value === 'object' && typeof value.render === 'function' && typeof value.invalidate === 'function';

const redactBase64 = token => (
  token.endsWith('=')
  || (/[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token))
  || (token.length % 4 === 0 && (!token.includes('/') || /^[/+]+$/.test(token)) && (/[A-Z]/.test(token) || /\d/.test(token) || /[+/]/.test(token)))
    ? '[base64 redacted]'
    : token
);

export function sanitizeRenderText(value) {
  return stripVTControlCharacters(String(value ?? ''))
    .replace(/\r\n?/g, '\n')
    .replaceAll('\t', ' ')
    .replace(CONTROL_AND_BIDI, '')
    .replace(PEM_PRIVATE_KEY, '[private-key redacted]')
    .replace(DATA_URI_B64, '[base64 redacted]')
    .replace(BEARER_TOKEN, '$1 [redacted]')
    .replace(KNOWN_SECRET_TOKEN, '[secret redacted]')
    .replace(QUOTED_SECRET_KV, '$1$2$1$3$4[redacted]$4')
    .replace(UNQUOTED_SECRET_KV, '$1$2[redacted]')
    .replace(LONG_BASE64_TOKEN, redactBase64);
}

export const sanitizeSingleLine = value => sanitizeRenderText(value).replace(/\s*\n+\s*/g, ' ').trim();

function isWideCodePoint(cp) {
  return cp >= 0x1100 && (
    cp <= 0x115f || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xa960 && cp <= 0xa97c) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6b) || (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x16fe0 && cp <= 0x18df2) || (cp >= 0x1aff0 && cp <= 0x1b2fb) || (cp >= 0x1d300 && cp <= 0x1d376)
    || cp === 0x1f004 || cp === 0x1f0cf || cp === 0x1f18e || (cp >= 0x1f191 && cp <= 0x1f19a)
    || (cp >= 0x1f200 && cp <= 0x1f265) || (cp >= 0x1f300 && cp <= 0x1f64f)
    || (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x1f900 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function visibleWidth(text) {
  let total = 0;
  for (const { segment } of SEGMENTER.segment(stripVTControlCharacters(String(text ?? '')).replace(CONTROL_AND_BIDI, ''))) {
    if (/^[\p{Mark}\p{Cf}\n]+$/u.test(segment)) continue;
    const cp = segment.codePointAt(0);
    total += /\p{Emoji_Presentation}|\uFE0F|\u200D|\p{Regional_Indicator}|\u20e3/u.test(segment) || isWideCodePoint(cp) ? 2 : 1;
  }
  return total;
}

export function fitWidth(text, maxWidth) {
  const cols = Math.max(1, Math.floor(Number.isFinite(maxWidth) ? maxWidth : 80));
  const clean = sanitizeSingleLine(text);
  if (visibleWidth(clean) <= cols) return clean;
  if (cols === 1) return '~';
  let out = '';
  let used = 0;
  for (const { segment } of SEGMENTER.segment(clean)) {
    const w = visibleWidth(segment);
    if (used + w > cols - 1) break;
    out += segment;
    used += w;
  }
  return `${out}~`;
}

export function wrapWidth(text, maxWidth) {
  const cols = Math.max(1, Math.floor(Number.isFinite(maxWidth) ? maxWidth : 80));
  const raw = String(text ?? '');
  if (raw === '') return [''];
  const lines = [];
  for (const paragraph of raw.split('\n')) {
    if (visibleWidth(paragraph) <= cols) { lines.push(paragraph); continue; }
    let line = '';
    let used = 0;
    for (const { segment } of SEGMENTER.segment(stripVTControlCharacters(paragraph).replace(CONTROL_AND_BIDI, ''))) {
      const w = visibleWidth(segment);
      if (w > cols) { if (line) { lines.push(line); line = ''; used = 0; } lines.push('?'); continue; }
      if (used + w > cols) { lines.push(line); line = segment; used = w; }
      else { line += segment; used += w; }
    }
    lines.push(line);
  }
  return lines;
}

export function createTextComponent(text, { TextCtor, paddingX = 0, paddingY = 0, lastComponent } = {}) {
  const safe = String(text ?? '');
  if (typeof TextCtor === 'function') {
    if (lastComponent instanceof TextCtor && typeof lastComponent.setText === 'function') { lastComponent.setText(safe); return lastComponent; }
    return new TextCtor(safe, paddingX, paddingY);
  }
  if (lastComponent?.__tuiModesText === true) { lastComponent.setText(safe); return lastComponent; }
  let current = safe;
  let cachedWidth = -1;
  let cachedLines = null;
  const pad = ' '.repeat(Math.max(0, Math.floor(paddingX)));
  return {
    __tuiModesText: true,
    get text() { return current; },
    setText(next) { current = String(next ?? ''); cachedWidth = -1; cachedLines = null; },
    invalidate() { cachedWidth = -1; cachedLines = null; },
    render(width) {
      const cols = Math.max(1, Math.floor(Number.isFinite(width) ? width : 80));
      if (cachedLines !== null && cachedWidth === cols) return [...cachedLines];
      const wrapped = wrapWidth(current, Math.max(1, cols - pad.length * 2)).map(line => (pad ? `${pad}${line}` : line));
      cachedWidth = cols;
      cachedLines = wrapped;
      return [...wrapped];
    },
  };
}

function styleText(theme, token, text) {
  return token && typeof theme?.fg === 'function' ? theme.fg(token, String(text ?? '')) : String(text ?? '');
}

export function summarizeSafeData(value, depth = 0) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return sanitizeSingleLine(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary: ${value.byteLength} bytes]`;
  if (depth >= 2) return Array.isArray(value) ? `[${value.length} items]` : '{...}';
  if (Array.isArray(value)) return `[${value.slice(0, 6).map(item => summarizeSafeData(item, depth + 1)).join(', ')}${value.length > 6 ? ', ...' : ''}]`;
  if (!isPlainObject(value)) return sanitizeSingleLine(String(value));
  const parts = [];
  for (const key of Object.keys(value)) {
    parts.push(key.startsWith('_') || PRIVATE_KEY_NAMES.test(key) ? `${key}=[redacted]` : `${key}=${summarizeSafeData(value[key], depth + 1)}`);
    if (parts.length >= 8) break;
  }
  return `{${parts.join(', ')}}`;
}

function extractResultBlocks(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const textLines = [];
  const attachments = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = sanitizeRenderText(block.text);
      if (cleaned.length > 0) textLines.push(...cleaned.split('\n'));
    } else if (block.type === 'image') {
      attachments.push(`[image: ${typeof block.mimeType === 'string' ? sanitizeSingleLine(block.mimeType) : 'image'}]`);
    } else if (typeof block.type === 'string') attachments.push(`[${sanitizeSingleLine(block.type)}]`);
  }
  if (textLines.length === 0 && typeof result?.text === 'string') {
    const cleaned = sanitizeRenderText(result.text);
    if (cleaned.length > 0) textLines.push(...cleaned.split('\n'));
  }
  return { textLines, attachments };
}

function formatCallHeader(toolName, args, preset) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const str = key => (typeof safeArgs[key] === 'string' ? sanitizeSingleLine(safeArgs[key]) : '');
  const limit = preset === 'minimal' ? 48 : preset === 'compact' ? 64 : preset === 'verbose' ? 120 : 88;
  switch (toolName) {
    case 'read': {
      const offsetRaw = safeArgs.offset !== undefined ? sanitizeSingleLine(safeArgs.offset) : '';
      const limitRaw = safeArgs.limit !== undefined ? sanitizeSingleLine(safeArgs.limit) : '';
      let range = '';
      if (offsetRaw !== '' || limitRaw !== '') {
        const start = offsetRaw === '' ? 1 : Number(offsetRaw);
        const count = limitRaw === '' ? Number.NaN : Number(limitRaw);
        const endDisplay = Number.isFinite(start) && Number.isFinite(count) ? `-${start + count - 1}` : (limitRaw !== '' ? `+${limitRaw}` : '');
        range = `:${offsetRaw === '' ? '1' : offsetRaw}${endDisplay}`;
      }
      return { prefix: 'read', detail: `${fitWidth(str('path') || '...', limit)}${range}` };
    }
    case 'bash':
    case 'powershell': {
      const suffix = (preset === 'standard' || preset === 'verbose') && Number.isFinite(safeArgs.timeout) ? ` (timeout ${safeArgs.timeout}s)` : '';
      return { prefix: toolName === 'powershell' ? 'PS>' : '$', detail: `${fitWidth(str('command') || str('script') || '...', limit)}${suffix}` };
    }
    case 'edit':
      return { prefix: 'edit', detail: `${fitWidth(str('path') || '...', limit)}${preset === 'verbose' && Array.isArray(safeArgs.edits) ? ` (${safeArgs.edits.length} edits)` : ''}` };
    case 'write': {
      const lines = typeof safeArgs.content === 'string' ? safeArgs.content.split('\n').length : 0;
      return { prefix: 'write', detail: `${fitWidth(str('path') || '...', limit)}${preset === 'minimal' || lines === 0 ? '' : ` (${lines} lines)`}` };
    }
    case 'find':
      return { prefix: 'find', detail: `${fitWidth(str('pattern') || '*', limit)}${preset !== 'minimal' && str('path') ? ` in ${fitWidth(str('path'), 32)}` : ''}` };
    case 'grep': {
      const dir = preset !== 'minimal' && str('path') ? ` in ${fitWidth(str('path'), 32)}` : '';
      const glob = preset === 'verbose' && str('glob') ? ` [${fitWidth(str('glob'), 24)}]` : '';
      return { prefix: 'grep', detail: `${fitWidth(str('pattern') || '...', limit)}${dir}${glob}` };
    }
    case 'ls':
      return { prefix: 'ls', detail: fitWidth(str('path') || '.', limit) };
    default:
      return { prefix: sanitizeSingleLine(toolName || 'tool'), detail: fitWidth(summarizeSafeData(safeArgs), limit) };
  }
}

export function renderBuiltinCall({ toolName, args, preset = 'standard', theme, TextCtor, lastComponent }) {
  const { prefix, detail } = formatCallHeader(toolName, args, preset);
  const title = typeof theme?.bold === 'function' ? theme.bold(prefix) : prefix;
  return createTextComponent(`${styleText(theme, 'toolTitle', title)} ${styleText(theme, 'accent', detail)}`.trimEnd(), { TextCtor, lastComponent });
}

function summarizeResult({ toolName, blocks, details, isError }) {
  const nonEmpty = blocks.textLines.filter(line => line.trim().length > 0);
  if (isError) return { token: 'error', text: fitWidth(typeof details?.error === 'string' ? sanitizeSingleLine(details.error) : (nonEmpty[0] || 'error'), 96) };
  if (blocks.attachments.length > 0 && blocks.textLines.length === 0) return { token: 'success', text: blocks.attachments.join(' ') };
  const exitCode = Number.isInteger(details?.exitCode) ? details.exitCode : null;
  if (toolName === 'bash' || toolName === 'powershell') {
    const failed = exitCode !== null && exitCode !== 0;
    return { token: failed ? 'error' : 'success', text: `${failed ? `exit ${exitCode}` : 'done'} (${nonEmpty.length} lines)` };
  }
  if (toolName === 'edit') {
    const diff = typeof details?.diff === 'string' ? sanitizeRenderText(details.diff).split('\n') : [];
    const added = diff.filter(l => l.startsWith('+') && !l.startsWith('+++')).length;
    const removed = diff.filter(l => l.startsWith('-') && !l.startsWith('---')).length;
    return { token: 'success', text: diff.length > 0 ? `edited (+${added} -${removed})` : `edited (${nonEmpty.length} lines)` };
  }
  const unit = toolName === 'find' ? 'files' : toolName === 'grep' ? 'matches' : toolName === 'ls' ? 'entries' : 'lines';
  return { token: 'success', text: `${toolName === 'write' ? 'wrote ' : ''}${nonEmpty.length} ${unit}${details?.truncation?.truncated ? ' [truncated]' : ''}` };
}

export function renderBuiltinResult({ toolName, result, options = {}, preset = 'standard', theme, TextCtor, lastComponent }) {
  const expanded = options.expanded === true;
  const isError = options.isError === true || result?.isError === true;
  const blocks = extractResultBlocks(result);
  const details = result?.details && typeof result.details === 'object' ? result.details : undefined;
  if (options.isPartial === true) {
    const head = styleText(theme, 'warning', PARTIAL_VERBS[toolName] ?? 'Running...');
    const tail = (expanded || preset === 'standard' || preset === 'verbose') && blocks.textLines.length > 0
      ? `\n${styleText(theme, 'dim', fitWidth(blocks.textLines[blocks.textLines.length - 1], 100))}` : '';
    return createTextComponent(`${head}${tail}`, { TextCtor, lastComponent });
  }
  if (preset === 'minimal' && !expanded && !isError) return createTextComponent('', { TextCtor, lastComponent });
  const summary = summarizeResult({ toolName, blocks, details, isError });
  const allLines = [...blocks.attachments, ...blocks.textLines];
  const previewCap = expanded ? 200 : (preset === 'compact' ? 0 : preset === 'standard' ? 3 : preset === 'verbose' ? 8 : 0);
  const lines = [styleText(theme, summary.token, summary.text)];
  if (previewCap > 0 && allLines.length > 0) {
    for (const line of allLines.slice(0, previewCap)) lines.push(styleText(theme, 'toolOutput', line));
    if (allLines.length > previewCap) lines.push(styleText(theme, 'muted', `... ${allLines.length - previewCap} more lines`));
  }
  if ((preset === 'verbose' || expanded) && details) {
    const safeMeta = summarizeSafeData(details);
    if (safeMeta && safeMeta !== '{}') lines.push(styleText(theme, 'dim', fitWidth(`details: ${safeMeta}`, 120)));
  }
  return createTextComponent(lines.join('\n'), { TextCtor, lastComponent });
}
