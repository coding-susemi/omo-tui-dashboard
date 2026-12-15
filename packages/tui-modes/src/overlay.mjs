import { flowCards } from '../../coordination/src/render.mjs';
import { t as collabText } from '../../coordination/src/i18n.mjs';
import { clean } from '../../dag/src/model.mjs';
import { t as dagText } from '../../dag/src/i18n.mjs';
import { t as todoText } from '../../todo/src/i18n.mjs';
import { validateConfig } from './config.mjs';
import { PRESETS } from './presets.mjs';
import { truncateToWidth, visibleWidth } from './terminal-width.mjs';

const { tabs, anchor, width, minWidth, maxHeight } = PRESETS.overlay.slots.overlay;
const labels = { todo: 'Todo', workers: 'Workers', dag: 'DAG', collab: 'Collab' };
const marks = { pending: '[ ]', in_progress: '[•]', completed: '[✓]', abandoned: '[×]' };
const links = { connected: 'live', 'no-carrier': 'noCarrier', disabled: 'disabled', error: 'error', closed: 'closed' };
const plain = value => clean(value).replace(/\s+/gu, ' ').trim();
const join = parts => parts.map(plain).filter(Boolean).join(' · ');
const row = (id, title, detail) => ({ id, title: plain(title), detail: join(detail) });
const graphemes = new Intl.Segmenter();

// Senpi provides the key decoder. Standalone Node runs also accept raw VT sequences.
const keys = await import('@earendil-works/pi-tui').catch(error => {
  if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code) &&
    error.message.includes("'@earendil-works/pi-tui'")) return {};
  throw error;
});
const vt = new Map([
  ['\x1b', 'escape'], ['\t', 'tab'], ['\x1b[Z', 'shift+tab'], ['\r', 'enter'], ['\n', 'enter'],
  ['\x7f', 'backspace'], ['\b', 'backspace'], ['\x1b[5~', 'pageUp'], ['\x1b[6~', 'pageDown'],
  ['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'right'], ['\x1b[D', 'left'], ['\x1b[103;3u', 'alt+g'],
]);

function records(tab, snapshot, language) {
  const { todo, workers, dag, collab } = snapshot ?? {};
  const waiting = [[], collabText(language, 'checking')];
  switch (tab) {
    case 'todo': {
      if (!todo || todo.availability === 'waiting') return [[], todoText(language, 'waitingBody')];
      if (!Array.isArray(todo.phases)) return [[], todoText(language, 'errorBody')];
      return [todo.phases.flatMap((phase, i) => {
        const { taskKeys, counts } = todo.phaseSummaries[i];
        return phase.tasks.map((task, j) => row(taskKeys[j], `${marks[task.status]} ${task.content}`,
          [phase.name, `${counts.closed}/${counts.total} ${todoText(language, 'closed')}`]));
      }), todoText(language, 'emptyBody')];
    }
    case 'workers': {
      if (!workers?.roots?.length && !snapshot?.sessionId) return waiting;
      if (!Array.isArray(workers?.roots)) return [[], dagText(language, 'noData')];
      return [workers.roots.map(task => row(task.id, join([task.status, task.description || task.id]),
        [task.progress, task.agent, task.model, task.reasoningEffort, task.id])), dagText(language, 'noWorkers')];
    }
    case 'dag': {
      if (!dag?.runs?.length && !snapshot?.sessionId) return waiting;
      if (!Array.isArray(dag?.runs)) return [[], dagText(language, 'noData')];
      return [dag.runs.flatMap(run => {
        if (!run.layers?.length) return row(run.id, join([run.name, run.error || run.status]), [run.id]);
        const names = new Map(run.nodes.map(node => [node.id, node.label]));
        const parents = Map.groupBy(run.edges, edge => edge.to);
        return run.layers.flatMap((nodes, i) => nodes.map(node => {
          const deps = parents.get(node.id)?.map(edge => names.get(edge.from)).join(', ');
          return row(JSON.stringify([run.id, node.id]),
            join([dagText(language, 'stage', { index: i + 1 }), node.state, node.label, run.name]),
            [node.error, deps ? `← ${deps}` : dagText(language, 'startNode'), run.name, node.taskId]);
        }));
      }), dagText(language, 'emptyTitle')];
    }
    case 'collab': {
      if (!collab?.status || !Array.isArray(collab.events)) return waiting;
      const { status, events, advisor, advisorScope } = collab;
      const cards = flowCards(events, { language, now: snapshot.updatedAt ?? 0 });
      const rows = cards.map(({ event, who, said, answer, state, kind, at, time }) =>
        row(JSON.stringify([event.kind, event.id ?? event.ts, who]), join([state, who, said || answer]),
          [said && answer, kind, at, time]));
      const link = collabText(language, links[status.state] ?? 'checking');
      if (!rows.length) rows.push(row('flow', collabText(language, 'emptyFlow'), [link, status.protocol]));
      const key = advisor?.state === 'on' ? 'advisorOn' : advisor?.state === 'off' ? 'advisorOff' : 'advisorNone';
      rows.push(row('advisor', join([collabText(language, 'advisor'), collabText(language, key),
        advisorScope === 'global' ? 'global' : '', link]), [advisor ? collabText(language, 'stats', advisor) : link]));
      return [rows];
    }
    default: throw new RangeError(`Unknown dashboard tab: ${tab}`);
  }
}

class DashboardTabsComponent {
  focused = false;
  index = 0;
  views = tabs.map(() => ({ expanded: new Set(), scroll: 0 }));

  constructor(tui, theme, session) {
    this.tui = tui;
    this.theme = theme;
    this.session = session;
  }

  get page() {
    // The tab strip and key legend each occupy three rows including their rules.
    return Math.max(1, Math.floor((this.tui.terminal?.rows ?? 24) * parseInt(maxHeight, 10) / 100) - 6);
  }

  selection(move = 0) {
    const view = this.views[this.index];
    const [items, empty] = records(tabs[this.index], this.session.snapshotGetter(), this.session.language);
    const query = view.filter?.toLowerCase();
    const rows = query ? items.filter(item => `${item.title} ${item.detail}`.toLowerCase().includes(query)) : items;
    const prior = rows.findIndex(item => item.id === view.selected);
    const index = Math.min(rows.length - 1, Math.max(0, Math.max(0, prior) + move));
    if (rows[index]) view.selected = rows[index].id;
    return { view, rows, index, empty: query && items.length ? 'No matches' : empty };
  }

  handleInput(data) {
    if (this.session.closed || typeof data !== 'string' || keys.isKeyRelease?.(data)) return;
    try {
      const legacy = /^\x1b[a-z]$/.test(data) ? `alt+${data[1]}` : data.length === 1 ? data : undefined;
      const key = keys.parseKey?.(data) ?? vt.get(data) ?? legacy;
      const view = this.views[this.index];
      const filtering = view.filter !== undefined;
      if (key === 'alt+g' || (key === this.session.shortcut && (!filtering || key.includes('+'))) ||
        (!filtering && (key === 'q' || key === 'escape'))) return this.session.close();
      if (key === 'tab' || key === 'right') this.index = (this.index + 1) % tabs.length;
      else if (key === 'shift+tab' || key === 'left') this.index = (this.index + tabs.length - 1) % tabs.length;
      else if (key === 'up' || key === 'down') this.selection(key === 'up' ? -1 : 1);
      else if (key === 'pageUp' || key === 'pageDown') this.selection(key === 'pageUp' ? -this.page : this.page);
      else if (key === 'enter') {
        const { rows, index } = this.selection();
        if (rows[index] && !view.expanded.delete(view.selected)) view.expanded.add(view.selected);
      } else if (key === 'escape') view.filter = undefined;
      else if (filtering && key === 'backspace') {
        const last = graphemes.segment(view.filter).containing(view.filter.length - 1);
        view.filter = last ? view.filter.slice(0, last.index) : undefined;
      } else if (filtering) {
        const text = keys.decodeKittyPrintable?.(data) ?? data.replace(/^\x1b\[200~(.*)\x1b\[201~$/su, '$1');
        if (/[\p{Control}\u202a-\u202e\u2066-\u2069]/u.test(text)) return;
        view.filter += text;
      } else if (/^[1-4]$/.test(key)) this.index = Number(key) - 1;
      else if (key === '/') view.filter = '';
      else return;
      this.tui.requestRender();
    } catch (error) {
      this.session.close(error instanceof Error ? error : new TypeError('Dashboard input failed', { cause: error }));
    }
  }

  invalidate() {} // Every frame uses the latest published snapshot and theme.

  render(columns) {
    if (this.session.closed || !Number.isInteger(columns) || columns < 4) return [];
    try {
      const { view, rows, index, empty } = this.selection();
      const paint = (role, text) => this.theme?.fg?.(role, text) ?? text;
      const inner = columns - 4, rule = '─'.repeat(columns - 2), edge = paint('border', '│');
      const line = (text, role = 'text', cursor = '') => {
        const clipped = truncateToWidth(text, inner);
        return `${edge} ${paint(role, clipped)}${cursor}${' '.repeat(inner - visibleWidth(clipped))} ${edge}`;
      };
      const heading = tabs.map((name, i) => {
        const label = `${i + 1} ${labels[name]}`;
        return i === this.index ? `[${label}]` : label;
      }).join('  ');
      const body = [];
      let start = 0, end = 0;
      rows.forEach((item, i) => {
        const open = view.expanded.has(item.id);
        if (i === index) start = body.length;
        body.push([`${i === index ? '›' : ' '} ${open ? '▾' : '▸'} ${item.title}`, i === index ? 'accent' : 'text']);
        if (open) body.push([`    ↳ ${item.detail}`, 'muted']);
        if (i === index) end = body.length;
      });
      const page = this.page;
      if (body.length) view.scroll = Math.min(start, Math.max(0, end - page, Math.min(view.scroll, body.length - page)));
      const visible = body.slice(view.scroll, view.scroll + page).map(([text, role]) => line(text, role));
      if (!visible.length) visible.push(line(empty, 'muted'));
      const position = rows.length ? `${index + 1}/${rows.length}  ` : '';
      let hint = '↑↓ move  Enter fold  / filter  q close';
      if (view.filter !== undefined) {
        const prefix = 'Esc clear  / ';
        const room = inner - position.length - prefix.length;
        let query = view.filter;
        if (visibleWidth(query) > room) {
          const parts = graphemes.segment(query);
          let start = query.length, used = 1;
          while (start) {
            const { index, segment } = parts.containing(start - 1);
            used += visibleWidth(segment);
            if (used > room) break;
            start = index;
          }
          query = `…${query.slice(start)}`;
        }
        hint = prefix + query;
      }
      const cursor = this.focused && view.filter !== undefined ? keys.CURSOR_MARKER : '';
      return [
        paint('border', `╭${rule}╮`),
        line(heading.length <= inner ? heading : `${this.index + 1} ${labels[tabs[this.index]]}`, 'accent'),
        paint('border', `├${rule}┤`),
        ...visible,
        paint('border', `├${rule}┤`),
        line(position + hint, 'dim', cursor),
        paint('border', `╰${rule}╯`),
      ];
    } catch (error) {
      this.session.close(error instanceof Error ? error : new TypeError('Dashboard render failed', { cause: error }));
      return [];
    }
  }
}

export function createDashboardOverlay({ ctx, config, snapshotGetter, theme, language, onVisibilityChange }) {
  const shortcut = validateConfig({ keybindings: config?.keybindings }).config.keybindings.overlay.toLowerCase();
  let active, disposed = false;

  async function open(onMounted) {
    if (disposed || active) return false;
    const stopped = Promise.withResolvers();
    let done, mounted = false, failure;
    // Senpi's done pops the top overlay. Before onHandle that may still be the side panel.
    function release() {
      if (!session.closed || !mounted || !done) return;
      const finish = done;
      done = undefined;
      finish();
    }
    const session = {
      snapshotGetter, language, shortcut, closed: false,
      close(error) {
        if (session.closed) return;
        session.closed = true;
        failure = error;
        stopped.resolve();
        release();
      },
    };
    active = session;
    try {
      onVisibilityChange?.(true);
      const custom = ctx.ui.custom((tui, hostTheme, _kb, complete) => {
        done = complete;
        release();
        return new DashboardTabsComponent(tui, theme ?? hostTheme, session);
      }, {
        overlay: true, overlayOptions: { anchor, width, minWidth, maxHeight },
        onHandle() {
          mounted = true;
          if (session.closed) release();
          else onMounted?.();
        },
      });
      await Promise.race([custom, stopped.promise]);
      if (failure !== undefined) throw failure;
      return true;
    } finally {
      session.closed = true;
      active = undefined;
      onVisibilityChange?.(false);
    }
  }

  const close = () => active?.close();
  return {
    open, close,
    toggle: () => active ? close() : open(),
    dispose() { disposed = true; close(); },
  };
}
