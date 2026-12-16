import { clean } from '../../dag/src/model.mjs';
import { t as dagText } from '../../dag/src/i18n.mjs';
import { t as todoText } from '../../todo/src/i18n.mjs';
import { t as collabText } from '../../coordination/src/i18n.mjs';
import { flowCards } from '../../coordination/src/render.mjs';
import { DEFAULT_PRESET, PRESETS } from './presets.mjs';
import { renderQuotaLines } from './quota-limits.mjs';

// Senpi supplies pi-tui to extensions; standalone Node installs have no runtime dependencies.
const { visibleWidth, truncateToWidth } = await import('@earendil-works/pi-tui').catch(error => {
  if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code) && error.message.includes("'@earendil-works/pi-tui'")) {
    return import('./terminal-width.mjs');
  }
  throw error;
});

const dashboard = PRESETS['dashboard-summary'].slots.summary;
const shortRows = 18;
const leftShare = 0.55;
const gap = '  ';
const linkLabels = { connected: 'live', 'no-carrier': 'noCarrier', disabled: 'disabled',
  closed: 'closed', checking: 'checking', error: 'error' };
const singleLine = value => clean(value).replace(/\s+/gu, ' ').trim();
const details = parts => parts.filter(Boolean).join(' · ');
const tally = (done, total) => `${done}/${total}`;
const unknown = name => ({ name, count: '?', token: 'muted' });

function columnsOf({ width: limit, columns = limit ?? dashboard.breakpointColumns }) {
  return Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : dashboard.breakpointColumns;
}

// Fit plain text before applying the host theme. pi-tui adds SGR resets even to uncolored truncations.
function clip(text, columns) {
  if (visibleWidth(text) <= columns) return text;
  return clean(truncateToWidth(text, columns, '…'));
}

function todoCell(todo, language) {
  const { counts, availability, target } = todo ?? {};
  const name = todoText(language, 'todo');
  if (availability === 'waiting' || !counts) return { name, count: todoText(language, 'waiting') };
  if (!Number.isSafeInteger(counts.closed) || !Number.isSafeInteger(counts.total) ||
    counts.closed < 0 || counts.closed > counts.total) return { name, count: todoText(language, 'error'), token: 'error' };
  const dropped = Number.isSafeInteger(counts.dropped) && counts.dropped > 0
    ? `${todoText(language, 'dropped')}:${counts.dropped}` : '';
  return { name, count: tally(counts.closed, counts.total), detail: details([dropped, singleLine(target?.content)]) };
}

function workCell(name, states, language) {
  const running = states.filter(state => state === 'running').length;
  const failed = states.filter(state => state === 'failed').length;
  return {
    name,
    count: tally(states.filter(state => state === 'completed').length, states.length),
    detail: details([failed && dagText(language, 'failedCount', { count: failed }),
      running && dagText(language, 'runningCount', { count: running })]),
    token: failed ? 'error' : 'accent',
  };
}

function collabCell(collab, language) {
  const name = collabText(language, 'name');
  const link = collab?.status?.state;
  if (!Object.hasOwn(linkLabels, link) || !Array.isArray(collab.events)) return unknown(name);
  const cards = flowCards(collab.events, { language, now: 0 });
  const pending = cards.filter(card => card.pending).length;
  const failed = cards.filter(card => card.failed).length;
  const advisor = collab.advisorScope === 'session' && collab.advisor?.state === 'on';
  return {
    name,
    count: tally(cards.length - pending, cards.length),
    detail: details([collabText(language, linkLabels[link]),
      failed && collabText(language, 'failed', { count: failed }),
      pending && collabText(language, 'wait', { count: pending }),
      advisor && `${collabText(language, 'advisor')} ${collabText(language, 'advisorOn')}`]),
    token: failed || link === 'error' ? 'error' : 'accent',
  };
}

function cells(snapshot, language) {
  const { todo, workers, dag, collab } = snapshot ?? {};
  // Before the first publish the source has empty arrays, but no session yet.
  const ready = snapshot?.sessionId || collab?.status;
  const worker = ready && Array.isArray(workers?.roots)
    ? workCell('Workers', workers.roots.map(task => task.status), language) : unknown('Workers');
  const runs = ready && Array.isArray(dag?.runs) ? dag.runs : undefined;
  const graph = runs ? workCell('DAG', runs.flatMap(run => run.nodes.map(node => node.state)), language) : unknown('DAG');
  const run = runs?.find(item => item.status === 'running') ?? runs?.[0];
  return [todoCell(todo, language),
    { ...worker, detail: details([worker.detail, singleLine(workers?.active?.[0]?.description)]) },
    { ...graph, detail: details([graph.detail, singleLine(run?.error || run?.name)]) },
    collabCell(collab, language)];
}

const cellsCache = new WeakMap();
function cachedCells(snapshot, language) {
  if (!snapshot || typeof snapshot !== 'object') return cells(snapshot, language);
  let byLang = cellsCache.get(snapshot);
  if (byLang?.has(language)) return byLang.get(language);
  const computed = cells(snapshot, language);
  if (!byLang) cellsCache.set(snapshot, byLang = new Map());
  byLang.set(language, computed);
  return computed;
}

function countsLine(items, columns) {
  const full = items.map(item => `${item.name} ${item.count}`).join(gap);
  if (visibleWidth(full) <= columns) return full;
  return items.map(({ name, count }, index) => index ? `${name[0]}${count}` : count).join(' ');
}

function paint(theme, token, text) {
  return theme?.fg?.(token, text) ?? text;
}

function status(items, columns, theme) {
  const text = [countsLine(items, columns), items[0].detail].filter(Boolean).join(gap);
  return paint(theme, 'accent', clip(text, columns));
}

export function renderStatusLine(snapshot, opts = {}) {
  return status(cachedCells(snapshot, opts.language), columnsOf(opts), opts.theme);
}

export function renderSummaryLines(snapshot, opts = {}) {
  const columns = columnsOf(opts);
  const { theme, language, rows = opts.height ?? shortRows } = opts;
  const mode = PRESETS[opts.mode ?? opts.preset]?.slots?.summary.mode ?? DEFAULT_PRESET;
  const items = cachedCells(snapshot, language);

  function cell({ name, count, detail, token = 'accent' }, room) {
    const head = `${name} [${count}]`;
    if (visibleWidth(head) > room) return paint(theme, token, clip(`${name[0]} ${count}`, room));
    const rest = room - visibleWidth(head) - gap.length;
    const tail = detail && rest > 0 ? gap + clip(detail, rest) : '';
    return paint(theme, token, head) + tail;
  }

  switch (rows < shortRows ? 'minimal' : mode) {
    case 'minimal': return [status(items, columns, theme)];
    case 'compact': {
      const top = paint(theme, 'accent', clip(countsLine(items, columns), columns));
      return items[0].detail ? [top, clip(items[0].detail, columns)] : [top];
    }
    case 'standard': return items.map(item => cell(item, columns));
    case 'dashboard-summary': {
      if (columns < dashboard.breakpointColumns) return items.map(item => cell(item, columns));
      const split = Math.floor(columns * leftShare);
      return items.slice(0, 2).map((item, index) => {
        const left = cell(item, split - gap.length);
        return left + ' '.repeat(split - visibleWidth(left)) + cell(items[index + 2], columns - split);
      });
    }
    default: throw new RangeError(`Unknown summary mode: ${mode}`);
  }
}

export function createSummarySurface({ ctx, config = {}, theme, onTui, language, now = Date.now }) {
  const { ui } = ctx;
  let snapshot, quota, tui, disposed = false, footerOwned = false, themeRev = 0;

  function component(host, hostTheme, footer = false) {
    let cache;
    return {
      invalidate() { cache = undefined; },
      render(columns) {
        if (disposed) return [];
        const rows = host.terminal?.rows;
        if (cache && cache.columns === columns && cache.rows === rows && cache.snapshot === snapshot &&
          (footer || cache.quota === quota) && cache.themeRev === themeRev) return cache.lines;
        const opts = { columns, rows, language, preset: config.preset, theme: theme ?? hostTheme, nowMs: now() };
        let lines;
        if (footer) {
          lines = [renderStatusLine(snapshot, opts)];
        } else {
          const summaryLines = config.docked ? [] : renderSummaryLines(snapshot, opts);
          const quotaLines = quota ? renderQuotaLines(quota, opts) : [];
          lines = [...summaryLines, ...quotaLines];
        }
        cache = { columns, rows, snapshot, quota, themeRev, lines };
        return lines;
      },
    };
  }

  function update(next, revision = themeRev) {
    if (disposed) return;
    snapshot = next;
    themeRev = revision;
    ui.setStatus('tui-modes', renderStatusLine(snapshot, { columns: tui?.terminal?.columns, language }));
    tui?.requestRender();
  }
  function updateQuota(nextQuota) {
    if (disposed) return;
    quota = nextQuota;
    tui?.requestRender();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    snapshot = quota = tui = undefined;
    ui.setWidget('tui-modes-summary', undefined);
    ui.setStatus('tui-modes', undefined);
    if (footerOwned) ui.setFooter(undefined);
  }

  try {
    ui.setWidget('tui-modes-summary', (host, th) => {
      if (!disposed) {
        tui = host;
        onTui?.(host);
      }
      return component(host, th);
    }, { placement: 'aboveEditor' });
    if (config.footerMode === 'replace') {
      footerOwned = true;
      ui.setFooter((host, th) => component(host, th, true));
    }
    update();
  } catch (error) {
    dispose();
    throw error;
  }
  return { update, updateQuota, dispose };
}
