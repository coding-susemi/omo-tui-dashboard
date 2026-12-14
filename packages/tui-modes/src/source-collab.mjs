import { watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readActivity, readAdvisor, readStatus } from '../../coordination/src/activity.mjs';
import { readJson } from '../../dag/src/storage.mjs';
import { clean } from '../../dag/src/model.mjs';

const api = Symbol.for('omo.agent-coordination.api.v1');
const ready = Symbol.for('omo.agent-coordination.api-ready.v1');
const advisor = Symbol.for('omo.oracle-advisor.v1');

// An optional extension can unload independently of the dashboard.
function optional(read) {
  try { return read(); }
  catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
}

export function collaboration({ agentDir, coordinationPaths = {}, host, env, sessionId }, changed) {
  const activity = coordinationPaths.activity ?? coordinationPaths.activityPath ?? join(agentDir, 'coordination-activity.jsonl');
  const status = coordinationPaths.status ?? coordinationPaths.statusPath;
  const log = coordinationPaths.advisor ?? coordinationPaths.advisorPath ?? join(agentDir, 'logs', 'oracle-advisor.jsonl');
  const receipt = coordinationPaths.receiptPath ?? join(agentDir, '.agent-coordination-install', 'receipt.json');
  const watcher = optional(() => watch(dirname(activity), { persistent: false }, (_, file) => {
    if (!file || file === basename(activity)) changed();
  }));
  watcher?.on('error', () => watcher.close());
  const unsubscribe = optional(() => host[advisor]?.runtime?.ledger?.subscribe?.(changed));

  function advisorState(saved) {
    const registration = host[advisor];
    const runtime = registration?.runtime;
    const job = optional(() => runtime?.getSessionStatus?.() === 'lead' && runtime.ledger?.jobFacts);
    if (registration?.disabled || job) {
      return { advisorScope: 'session', advisor: {
        state: !registration.disabled && job.status === 'active' ? 'on' : 'off',
        job: job?.job_id ?? null, consults: job?.counters?.consults ?? 0,
        stops: Object.values(job?.stops ?? {}).filter(stop => stop?.status === 'open').length,
        last: job?.opened_at ?? null,
      } };
    }
    if (!registration && saved?.sessionId === sessionId && saved.advisor?.state) {
      return { advisorScope: 'session', advisor: saved.advisor };
    }
    const summary = readAdvisor(log);
    return { advisorScope: summary.state === 'none' ? 'none' : 'global', advisor: summary };
  }

  async function snapshot() {
    let baseline = null;
    try {
      const hash = (await readJson(receipt))?.adapter?.baseline_sha256;
      if (typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash)) baseline = hash;
    } catch (error) {
      if (!(error instanceof SyntaxError || error.code)) throw error;
    }
    const record = status && readStatus(status);
    const saved = record?.sessionId && record.sessionId !== sessionId ? null : record;
    const disabled = env.OMO_AGENT_COORDINATION === '0';
    const broker = !disabled && optional(() => host[api] ?? host[ready]?.());
    const connected = broker?.version === 1 && typeof broker.getClient === 'function';
    const state = disabled ? 'disabled' : connected ? 'connected' : saved?.state ?? 'no-carrier';
    const protocol = disabled ? null : connected ? 'api v1' : saved?.protocol ?? null;
    const events = readActivity(activity, { session: sessionId }).map(({ id, ts, kind, phase, from, to, summary, ok, latency_ms }) =>
      ({ id, ts, kind, phase, from: clean(from), to: to === null ? null : clean(to), summary: clean(summary), ok, latency_ms }));
    return { status: { state, protocol, baseline }, events, ...advisorState(saved) };
  }
  return { snapshot, stop() { watcher?.close(); unsubscribe?.(); } };
}
