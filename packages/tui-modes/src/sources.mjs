import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isChildSession } from '../../todo/src/child-guard.mjs';
import { projectNativeTodo } from '../../todo/src/native-todo.mjs';
import { TaskData } from '../../dag/src/task-data.mjs';
import { layers, normalizeRun, sessionRuns, clean } from '../../dag/src/model.mjs';
import { workersSections } from '../../dag/src/render.mjs';
import { readJson } from '../../dag/src/storage.mjs';
import { collaboration } from './source-collab.mjs';

export function resolveTaskStateDir({ taskStateDir, env = process.env, cwd = process.cwd(), agentDir }) {
  const override = taskStateDir || env.OMO_HERDR_DAG_TASK_STATE_DIR || env.OMO_HERDR_TASK_STATE_DIR;
  if (override) return override;
  const local = join(cwd, '.omo', 'senpi-task');
  if (!agentDir || existsSync(local)) return local;
  const path = resolve(cwd);
  const hash = createHash('sha256').update(path).digest('hex').slice(0, 12);
  const project = join(agentDir, 'projects', `${basename(path)}-${hash}`, 'senpi-task');
  return existsSync(project) ? project : local;
}

// Feed the store's lowest-priority effort slot, never infer effort from a model name.
function withEffort(task) {
  const fallbackEffort = task?.fallbackEffort ?? task?.fallback_effort ?? task?.reasoning_effort;
  if (typeof fallbackEffort !== 'string' || task.effective_model?.reasoning_effort) return task;
  return { ...task, effective_model: { ...task.effective_model, reasoning_effort: fallbackEffort } };
}

async function checkpoints(directory, sessionId, cache) {
  let files;
  try { files = await readdir(directory); }
  catch (error) {
    if (error.code === 'ENOENT') { cache.clear(); return []; }
    throw error;
  }
  const present = new Set();
  const jsonFiles = files.filter(file => file.endsWith('.json'));
  const loaded = await Promise.all(jsonFiles.map(async file => {
    present.add(file);
    const full = join(directory, file);
    let signature;
    try {
      const meta = await stat(full);
      signature = `${meta.mtimeMs}:${meta.size}`;
    } catch (error) {
      if (error.code === 'ENOENT') { cache.delete(file); return null; }
      throw error;
    }
    const cached = cache.get(file);
    if (cached && cached.signature === signature) return cached.run ?? null;
    try {
      const raw = await readJson(full);
      if (raw?.schemaVersion !== 1 || raw.parentSessionId !== sessionId) {
        cache.set(file, { signature, run: null });
        return null;
      }
      const run = normalizeRun(raw);
      cache.set(file, { signature, run: run ?? null });
      return run ?? null;
    } catch (error) {
      if (!(error instanceof SyntaxError || error.code)) throw error;
      cache.set(file, { signature, run: null });
      return null;
    }
  }));
  const runs = loaded.filter(Boolean);
  for (const key of cache.keys()) {
    if (!present.has(key)) cache.delete(key);
  }
  return runs;
}

const layerCache = new WeakMap();
function cachedLayers(run, language) {
  let byLang = layerCache.get(run);
  if (byLang?.has(language)) return byLang.get(language);
  const computed = layers(run, language);
  if (!byLang) layerCache.set(run, byLang = new Map());
  byLang.set(language, computed);
  return computed;
}

function graph(disk, live, language) {
  const merged = new Map();
  for (const run of [...disk, ...live]) {
    if (typeof run.createdAt !== 'string' || run.nodes.some(node => node.taskId != null && typeof node.taskId !== 'string')) continue;
    const previous = merged.get(run.id);
    if (previous && Date.parse(previous.updatedAt) > Date.parse(run.updatedAt)) continue;
    merged.set(run.id, run);
  }
  const runs = [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { runs: runs.map(run => {
    try { return { ...run, layers: cachedLayers(run, language) }; }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      return { ...run, layers: [], error: error.message };
    }
  }) };
}

const channel = 'senpi:extension-rpc-event';
const empty = () => ({
  todo: projectNativeTodo([]), usage: null, workers: { tasks: [], ...workersSections({}) },
  dag: { runs: [] }, collab: { events: [], status: null, advisorScope: 'none', advisor: null },
});

export function createDataSource({ ctx, pi, cwd = ctx?.cwd ?? pi?.cwd ?? process.cwd(), taskStateDir,
  env = process.env, agentDir = env.SENPI_CODING_AGENT_DIR || env.OMO_CODING_AGENT_DIR ||
    env.PI_CODING_AGENT_DIR || join(homedir(), '.omo', 'agent'),
  coordinationPaths, language = 'en', now = Date.now, isChild, host = globalThis }) {
  const listeners = new Set();
  let state = empty(), active, disposed = false;
  const snapshot = () => structuredClone(state);
  function publish(data) {
    const { updatedAt, ...previous } = state;
    if (isDeepStrictEqual(previous, data)) return;
    state = { ...data, updatedAt: now() };
    for (const listener of listeners) listener(snapshot());
  }

  function stop() {
    const old = active;
    active = undefined;
    if (!old) return;
    clearTimeout(old.timer);
    old.controller?.abort();
    old.tasks.stop();
    old.unsubscribe?.();
    old.collab?.stop();
    state = empty();
  }

  function start() {
    if (active) return active.initial;
    if (disposed || pi?.sessionKind === 'worker' || !ctx?.hasUI || ctx.mode !== 'tui') return;
    const manager = ctx.sessionManager;
    const file = manager?.getSessionFile?.();
    if (isChildSession(file) || (typeof isChild === 'function' ? isChild(file) : isChild)) return;
    const sessionId = manager?.getSessionId?.();
    if (!sessionId) return;
    const stateDir = resolveTaskStateDir({ taskStateDir, env, cwd, agentDir });
    const scope = { sessionId, manager, directory: join(stateDir, 'dag', 'runs'), live: [],
      runCache: new Map(), queue: Promise.resolve(), requested: 0, published: 0 };
    const warn = message => {
      if (active === scope) ctx.ui?.notify?.(clean(message), 'warning');
    };
    function schedule(delay) {
      if (active !== scope || scope.timer) return;
      scope.timer = setTimeout(() => {
        scope.timer = undefined;
        if (active === scope) void update(scope, false).catch(error => warn(error.message));
      }, delay);
    }
    scope.tasks = new TaskData({ cwd, sessionId, stateDir, notify: warn,
      read: async path => withEffort(await readJson(path)), onChange: () => schedule(50) });
    function receive(event) {
      if (active !== scope) return;
      const payload = event?.data;
      if (event?.name === 'omo.task.updated' && Array.isArray(payload?.tasks)) {
        if (scope.tasks.receive({ ...payload, tasks: payload.tasks.map(withEffort) })) schedule(50);
      }
      if (event?.name === 'omo.dag.updated') {
        try {
          const runs = sessionRuns(payload, sessionId, language);
          if (runs) { scope.live = runs; schedule(50); }
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          warn(error.message);
        }
      }
    }
    active = scope;
    try {
      scope.tasks.start();
      scope.collab = collaboration({ agentDir, coordinationPaths, host, env, sessionId }, () => schedule(150));
      const off = pi?.events?.on(channel, receive);
      scope.unsubscribe = typeof off === 'function' ? off : () => pi?.events?.off?.(channel, receive);
      scope.initial = update(scope, true).catch(error => {
        if (active === scope) stop();
        throw error;
      });
      return scope.initial;
    } catch (error) {
      stop();
      throw error;
    }
  }

  async function update(scope, branch) {
    const { manager, sessionId, tasks } = scope;
    if (branch) {
      scope.controller?.abort();
      scope.controller = new AbortController();
    }
    const { signal } = scope.controller;
    const revision = ++scope.requested;
    try {
      const leafId = manager.getLeafId();
      const current = () => active === scope && !signal.aborted && manager.getSessionId() === sessionId &&
        manager.getLeafId() === leafId && !isChildSession(manager.getSessionFile?.());
      if (!current()) return;
      // Serialize store reads, but never queue a new branch behind a cancelled one.
      const initial = !scope.loaded;
      scope.loaded = true;
      const store = scope.queue.then(async () => {
        if (active !== scope) return;
        if (initial) await tasks.refresh();
        else await tasks.refreshChanged();
      });
      scope.queue = store.catch(() => { scope.loaded = false; }); // Promise.all propagates the error to the caller.
      const todoRead = async () => {
        if (!branch) return state.todo;
        const entries = await manager.getBranch(leafId, { signal });
        const todo = projectNativeTodo(entries);
        if (todo.availability !== 'waiting' || !manager.getFullBranch || !current()) return todo;
        return projectNativeTodo(await manager.getFullBranch(leafId, { signal }));
      };
      const [todo, disk, collab] = await Promise.all([
        todoRead(), checkpoints(scope.directory, sessionId, scope.runCache), scope.collab.snapshot(), store,
      ]);
      if (!current()) return;
      // A watcher may have published while the selected branch was still loading.
      const usage = structuredClone(manager.getUsageTotals?.() ?? null);
      if (revision < scope.published) {
        if (branch) publish({ sessionId, todo, usage, workers: state.workers, dag: state.dag, collab: state.collab });
        return;
      }
      scope.published = revision;
      const dag = graph(disk, scope.live, language);
      const records = tasks.snapshot();
      const workers = { tasks: records, ...workersSections({ tasks: records, runs: dag.runs }) };
      publish({ sessionId, todo: branch ? todo : state.todo, usage, workers, dag, collab });
    } catch (error) {
      if (signal.aborted || active !== scope) return;
      if (error.name === 'SessionDisposedError') return stop();
      throw error;
    }
  }

  return {
    start, stop, snapshot,
    refresh: () => active && update(active, true),
    onChange(listener) {
      if (!disposed) listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() { disposed = true; listeners.clear(); stop(); },
  };
}
