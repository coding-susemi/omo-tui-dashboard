import { execFile as execFileCallback } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile as readFileDefault } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { clean } from '../../dag/src/model.mjs';

const execFileAsync = promisify(execFileCallback);

const { visibleWidth, truncateToWidth } = await import('@earendil-works/pi-tui').catch(error => {
  if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code) && error.message.includes("'@earendil-works/pi-tui'")) {
    return import('./terminal-width.mjs');
  }
  throw error;
});

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DEFAULT_POLL_MS = 60_000;
const DEFAULT_STALE_MS = 20_000;
const DEFAULT_EXEC_TIMEOUT_MS = 6_000;

function clip(text, columns) {
  if (columns <= 0) return '';
  if (visibleWidth(text) <= columns) return text;
  return clean(truncateToWidth(text, columns, '…'));
}

function paint(theme, token, text) {
  if (!text) return '';
  return theme?.fg?.(token, text) ?? text;
}

function clampPct(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function capitalize(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  return value[0].toUpperCase() + value.slice(1);
}

export function quotaColorToken(remainingPct) {
  if (remainingPct === null || remainingPct === undefined) return 'muted';
  if (remainingPct >= 50) return 'success';
  if (remainingPct >= 20) return 'warning';
  return 'error';
}

export function renderBlockBar(remainingPct, width = 6) {
  const pct = clampPct(remainingPct);
  if (pct === null) return '░'.repeat(width);
  const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

export function formatResetKst(iso, { nowMs = Date.now(), dateStyle = 'datetime' } = {}) {
  if (typeof iso !== 'string' || !iso.trim()) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const kst = new Date(ms + KST_OFFSET_MS);
  const nowKst = new Date(nowMs + KST_OFFSET_MS);
  const sameDay = kst.getUTCFullYear() === nowKst.getUTCFullYear() &&
    kst.getUTCMonth() === nowKst.getUTCMonth() &&
    kst.getUTCDate() === nowKst.getUTCDate();
  const pad = n => String(n).padStart(2, '0');
  const hhmm = `${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}`;
  if (sameDay) return hhmm;
  const mmdd = `${pad(kst.getUTCMonth() + 1)}/${pad(kst.getUTCDate())}`;
  return dateStyle === 'date' ? mmdd : `${mmdd} ${hhmm}`;
}

export function parseSubscriptionUsageJson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const accounts = raw.accounts;
  if (!accounts || typeof accounts !== 'object') return null;
  const entries = Object.entries(accounts)
    .filter(([key, val]) => key.startsWith('chatgpt-subscription/') && val && Array.isArray(val.windows) && val.windows.length > 0 && !val.error);
  if (entries.length === 0) return null;

  const preferred = entries.find(([key, val]) => key === 'chatgpt-subscription/default' && val.plan !== 'free') ??
    entries.find(([, val]) => val.plan && val.plan !== 'free') ??
    entries[0];

  const [, account] = preferred;
  const windows = account.windows
    .map(win => {
      const used = Number(win?.usedPercent);
      if (!Number.isFinite(used)) return null;
      const remainingPct = clampPct(100 - used);
      return {
        id: String(win.id ?? ''),
        label: String(win.label ?? (win.windowMinutes === 300 ? '5h' : '7d')),
        remainingPct,
        resetsAt: typeof win.resetsAt === 'string' ? win.resetsAt : '',
      };
    })
    .filter(Boolean);

  if (windows.length === 0) return null;
  return {
    plan: typeof account.plan === 'string' && account.plan ? capitalize(account.plan) : '',
    windows,
    updatedAt: Number.isFinite(account.updatedAt) ? account.updatedAt : null,
  };
}

export function parseAgyUsageResponse(responseText) {
  if (typeof responseText !== 'string' || !responseText.trim()) return null;
  const result = { gemini: {}, claude: {} };
  let matched = false;

  for (const rawLine of responseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;
    const [group, windowName, pctText, resetsAt = ''] = cols;
    const pctMatch = String(pctText).match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const remainingPct = clampPct(pctMatch[1]);
    if (remainingPct === null) continue;

    let target = null;
    if (/gemini/i.test(group)) target = result.gemini;
    else if (/claude/i.test(group)) target = result.claude;
    if (!target) continue;

    const entry = { remainingPct, resetsAt: resetsAt.trim() };
    if (/five\s*hour|5h/i.test(windowName)) {
      target.fiveHour = entry;
      matched = true;
    } else if (/weekly|7d/i.test(windowName)) {
      target.weekly = entry;
      matched = true;
    }
  }

  if (!matched) return null;
  return {
    gemini: Object.keys(result.gemini).length > 0 ? result.gemini : null,
    claude: Object.keys(result.claude).length > 0 ? result.claude : null,
  };
}

function buildWindowRuns(name, windows, { barWidth, dateStyle, nowMs, tight }) {
  const runs = [];
  const push = (token, text) => { if (text) runs.push({ token, text }); };

  push('text', name);
  windows.forEach((win, index) => {
    if (index > 0) push('muted', tight ? '·' : ' · ');
    else push('text', ' ');
    if (win.label) {
      push('muted', win.label);
      push('text', ' ');
    }
    const color = quotaColorToken(win.remainingPct);
    if (barWidth > 0) {
      push(color, renderBlockBar(win.remainingPct, barWidth));
      push('text', ' ');
    }
    push(color, `${win.remainingPct}%`);
    const reset = formatResetKst(win.resetsAt, { nowMs, dateStyle });
    if (reset) {
      push('dim', tight ? `(${reset})` : ` (${reset})`);
    }
  });
  return runs;
}

function collectPoolWindows(pool) {
  if (!pool) return [];
  const five = pool.fiveHour;
  const week = pool.weekly;
  if (five && week) {
    const samePct = five.remainingPct === week.remainingPct;
    const noResets = !five.resetsAt && !week.resetsAt;
    if (samePct && noResets) {
      return [{ label: '', remainingPct: five.remainingPct, resetsAt: '' }];
    }
    return [
      { label: '5h', ...five },
      { label: '7d', ...week },
    ];
  }
  if (five) return [{ label: '5h', ...five }];
  if (week) return [{ label: '7d', ...week }];
  return [];
}

function buildSegments(quota, spec) {
  const segments = [];
  if (quota?.gpt?.windows?.length) {
    const label = spec.includePlan && quota.gpt.plan ? `GPT ${quota.gpt.plan}` : 'GPT';
    segments.push(buildWindowRuns(label, quota.gpt.windows.slice(0, 2), spec));
  }
  const gemWindows = quota?.gemini?.weekly
    ? [{ label: '7d', ...quota.gemini.weekly }]
    : collectPoolWindows(quota?.gemini);
  if (gemWindows.length) {
    segments.push(buildWindowRuns(spec.shortNames ? 'Gem' : 'Gemini', gemWindows, spec));
  }
  const claudeWindows = quota?.claude?.weekly
    ? [{ label: '7d', ...quota.claude.weekly }]
    : collectPoolWindows(quota?.claude);
  if (claudeWindows.length) {
    segments.push(buildWindowRuns(spec.shortNames ? 'Cld' : 'Claude', claudeWindows, spec));
  }
  return segments;
}

function joinRuns(segments, { tight }) {
  const out = [{ token: 'accent', text: '▌' }, { token: 'text', text: ' ' }];
  segments.forEach((seg, index) => {
    if (index > 0) out.push({ token: 'border', text: tight ? '│' : ' │ ' });
    out.push(...seg);
  });
  return out;
}

function plainText(runs) {
  return runs.map(r => r.text).join('');
}

function paintRuns(runs, theme) {
  return runs.map(r => paint(theme, r.token, r.text)).join('');
}

export function renderQuotaLines(quota, opts = {}) {
  const columns = Number.isFinite(opts.columns) ? Math.max(0, Math.floor(opts.columns)) : 100;
  if (columns <= 0) return [];
  const budget = columns > 12 ? columns - 1 : columns;
  const { theme, nowMs = Date.now() } = opts;
  const tiers = [
    { barWidth: 6, dateStyle: 'datetime', includePlan: true, shortNames: false, tight: false },
    { barWidth: 6, dateStyle: 'date', includePlan: true, shortNames: false, tight: false },
    { barWidth: 5, dateStyle: 'date', includePlan: false, shortNames: false, tight: true },
    { barWidth: 4, dateStyle: 'date', includePlan: false, shortNames: true, tight: true },
    { barWidth: 0, dateStyle: 'date', includePlan: false, shortNames: true, tight: true },
  ];

  let chosen = null;
  for (const spec of tiers) {
    const segments = buildSegments(quota, { ...spec, nowMs });
    if (segments.length === 0) return [];
    const runs = joinRuns(segments, spec);
    if (visibleWidth(plainText(runs)) <= budget) {
      chosen = runs;
      break;
    }
  }

  let dataLine;
  if (chosen) {
    dataLine = paintRuns(chosen, theme);
  } else {
    const fallbackRuns = joinRuns(buildSegments(quota, { ...tiers.at(-1), nowMs }), tiers.at(-1));
    dataLine = paint(theme, 'muted', clip(plainText(fallbackRuns), budget));
  }

  const label = budget >= 24 ? '사용 한도' : '한도';
  const prefixPlain = `─ ${label} `;
  const prefixWidth = visibleWidth(prefixPlain);
  let dividerLine;
  if (budget <= prefixWidth + 2) {
    dividerLine = paint(theme, 'border', clip('─'.repeat(budget), budget));
  } else {
    const rest = budget - prefixWidth;
    dividerLine = paint(theme, 'border', '─ ') + paint(theme, 'accent', label) +
      paint(theme, 'border', ' ' + '─'.repeat(rest));
  }

  return [dividerLine, dataLine];
}

export function resolveAgyBinary({ env = process.env, exists = existsSync } = {}) {
  if (typeof env.AGY_BIN === 'string' && env.AGY_BIN.trim()) return env.AGY_BIN.trim();
  const pathEnv = env.PATH || env.Path || '';
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const exe of ['agy.exe', 'agy']) {
      const candidate = join(dir, exe);
      if (exists(candidate)) return candidate;
    }
  }
  const localAppData = env.LOCALAPPDATA;
  if (typeof localAppData === 'string' && localAppData.trim()) {
    const candidate = join(localAppData.trim(), 'agy', 'bin', 'agy.exe');
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function createQuotaPoller({
  agentDir,
  env = process.env,
  readFile = readFileDefault,
  execFileFn = execFileAsync,
  exists = existsSync,
  intervalMs = DEFAULT_POLL_MS,
  staleMs = DEFAULT_STALE_MS,
  timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  now = Date.now,
  setTimeout: scheduleTimeout = globalThis.setTimeout,
  clearTimeout: cancelTimeout = globalThis.clearTimeout,
  onUpdate,
} = {}) {
  let disposed = false;
  let timer;
  let inFlight = null;
  let controller = null;
  let lastAgyAttemptAt = 0;
  let cachedAgy = null;
  let currentQuota = null;
  let agyBinChecked = false;
  let agyBinPath = null;

  async function readGpt() {
    if (!agentDir) return null;
    try {
      const raw = await readFile(join(agentDir, 'subscription-usage.json'), 'utf8');
      return parseSubscriptionUsageJson(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async function readAgy(forceAgy) {
    if (!agyBinChecked) {
      agyBinChecked = true;
      agyBinPath = resolveAgyBinary({ env, exists });
    }
    const agyBin = agyBinPath;
    if (!agyBin) return cachedAgy;
    const t = now();
    if (!forceAgy && cachedAgy && t - lastAgyAttemptAt < staleMs) return cachedAgy;
    lastAgyAttemptAt = t;
    const ac = new AbortController();
    controller = ac;
    let guardTimer = null;
    let onAbort = null;
    try {
      const execPromise = Promise.resolve().then(() => execFileFn(agyBin, ['usage', '--json'], {
        timeout: timeoutMs,
        signal: ac.signal,
        windowsHide: true,
      }));
      execPromise.catch(() => {});
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new Error('agy usage aborted'));
        if (ac.signal.aborted) return onAbort();
        ac.signal.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs > 0) {
          guardTimer = scheduleTimeout(() => {
            guardTimer = null;
            ac.abort();
          }, timeoutMs);
          guardTimer?.unref?.();
        }
      });
      aborted.catch(() => {});
      const { stdout } = await Promise.race([execPromise, aborted]);
      const parsed = JSON.parse(String(stdout ?? '{}'));
      const agyData = parseAgyUsageResponse(parsed?.response);
      if (agyData) cachedAgy = agyData;
      return cachedAgy;
    } catch {
      return cachedAgy;
    } finally {
      if (guardTimer !== null) cancelTimeout(guardTimer);
      if (onAbort) ac.signal.removeEventListener('abort', onAbort);
      if (controller === ac) controller = null;
    }
  }

  async function pollOnce({ forceAgy = false } = {}) {
    if (disposed) return currentQuota;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const [gpt, agy] = await Promise.all([readGpt(), readAgy(forceAgy)]);
      if (disposed) return currentQuota;
      const next = (gpt || agy?.gemini || agy?.claude)
        ? { gpt, gemini: agy?.gemini ?? null, claude: agy?.claude ?? null }
        : null;
      if (!isDeepStrictEqual(currentQuota, next)) {
        currentQuota = next;
        onUpdate?.(structuredClone(next));
      }
      return currentQuota;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function start() {
    if (disposed || timer) return;
    void pollOnce({ forceAgy: true });
    if (intervalMs > 0) {
      timer = setInterval(() => {
        if (!disposed) void pollOnce({ forceAgy: true });
      }, intervalMs);
      timer.unref?.();
    }
  }

  function refreshIfStale() {
    if (disposed) return;
    void pollOnce({ forceAgy: now() - lastAgyAttemptAt >= staleMs });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    controller?.abort();
    controller = null;
  }

  return {
    start,
    pollOnce,
    refreshIfStale,
    dispose,
    snapshot: () => structuredClone(currentQuota),
  };
}
