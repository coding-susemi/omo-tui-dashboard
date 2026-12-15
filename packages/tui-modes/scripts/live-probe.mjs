// Copied into the isolated agent beside the installer wrapper, never shipped.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import dashboard from './omo-herdr-dashboard.js';
import { observeDashboard } from './live-resources.mjs';

export default function probe(pi) {
  const { QA_ROOT: root } = process.env;
  const epoch = randomUUID();
  const ledger = observeDashboard(pi, process.env.QA_FAILED_UNSUBSCRIBE === '1');
  // Only the seeded search session has a coordination carrier and advisor.
  // Exercise the normal snapshot adapter rather than replacing pane output.
  const host = process.argv.includes(join(root, 'split.jsonl')) ? {
    [Symbol.for('omo.agent-coordination.api.v1')]: { version: 1, getClient() {} },
    [Symbol.for('omo.oracle-advisor.v1')]: { runtime: {
      getSessionStatus: () => 'lead',
      ledger: { jobFacts: { job_id: 'search', status: 'active', counters: { consults: 2 },
        opened_at: new Date(Date.now() - 65000).toISOString() } },
    } },
  } : undefined;
  const api = dashboard(ledger.dashboardPi, { host });
  const record = (kind, data) => {
    const { activeListeners, activeTimers, activeOverlays } = api;
    appendFileSync(join(root, 'events.jsonl'), JSON.stringify({
      epoch, kind, pid: process.pid, activeListeners, activeTimers, activeOverlays, ...data,
    }) + '\n');
  };
  pi.events.on('tui-modes:ready', event => record('ready', { quarantined: event.quarantined }));
  pi.on('session_start', (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    record('start', { id, file: ctx.sessionManager.getSessionFile(), reason: event.reason });
    ctx.ui.setStatus('qa', `QA:${epoch.slice(0, 6)}`);
  });
  // Registered after the actual dashboard's awaited teardown.
  pi.on('session_shutdown', async event => {
    const observed = await ledger.finish();
    record('stop', { reason: event.reason, observed });
  });
  pi.registerCommand('qa', {
    description: 'Drive isolated dashboard events',
    async handler(arg, ctx) {
      const requestId = 'question';
      switch (arg) {
        case 'block':
        case 'async':
          pi.events.emit('ask-user:asked', { request: { requestId, waitForAnswer: arg === 'block' } });
          pi.events.emit('herdr:blocked', { id: requestId, active: true });
          break;
        case 'clear':
          pi.events.emit('herdr:blocked', { id: requestId, active: false });
          pi.events.emit('ask-user:closed', { requestId, status: 'cancelled' });
          break;
        case 'switch':
          await ctx.switchSession(join(root, 'second.jsonl'));
          return;
        case 'quit':
          ctx.shutdown();
          return;
        default: throw new Error(`Unexpected probe: ${arg}`);
      }
      record(arg);
      ctx.ui.notify(`Event handled: ${arg}`, 'info');
    },
  });
}
