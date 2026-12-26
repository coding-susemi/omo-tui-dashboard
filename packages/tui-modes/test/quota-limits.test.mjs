import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import {
  createQuotaPoller,
  formatResetKst,
  parseAgyUsageResponse,
  parseSubscriptionUsageJson,
  quotaColorToken,
  renderBlockBar,
  renderQuotaLines,
} from '../src/quota-limits.mjs';
import { createSummarySurface } from '../src/summary.mjs';
import { width } from '../../dag/src/render.mjs';

const NOW_MS = Date.parse('2026-12-16T22:15:00Z'); // 2026-12-17 07:15 KST

test('parseSubscriptionUsageJson extracts remaining percent and prefers paid account', () => {
  const parsed = parseSubscriptionUsageJson({
    accounts: {
      'chatgpt-subscription/free-one': {
        plan: 'free',
        windows: [{ id: 'codex:primary', label: '30d', usedPercent: 0, resetsAt: '2026-11-22T14:06:31.000Z' }],
      },
      'chatgpt-subscription/default': {
        plan: 'pro',
        updatedAt: 1797458565619,
        windows: [{ id: 'codex:primary', label: '7d', usedPercent: 74, resetsAt: '2026-12-21T23:47:11.000Z' }],
      },
    },
  });
  assert.equal(parsed.plan, 'Pro');
  assert.deepEqual(parsed.windows, [
    { id: 'codex:primary', label: '7d', remainingPct: 26, resetsAt: '2026-12-21T23:47:11.000Z' },
  ]);
});

test('parseAgyUsageResponse maps Gemini and Claude pools cleanly', () => {
  const response = [
    'Gemini Models\tWeekly Limit Remaining\t62%\t2026-12-19T19:14:04Z',
    'Gemini Models\tFive Hour Limit Remaining\t93%\t2026-12-17T00:57:27Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
  ].join('\n');
  const parsed = parseAgyUsageResponse(response);
  assert.deepEqual(parsed, {
    gemini: {
      fiveHour: { remainingPct: 93, resetsAt: '2026-12-17T00:57:27Z' },
      weekly: { remainingPct: 62, resetsAt: '2026-12-19T19:14:04Z' },
    },
    claude: {
      fiveHour: { remainingPct: 100, resetsAt: '' },
      weekly: { remainingPct: 100, resetsAt: '' },
    },
  });
});

test('formatResetKst renders same-day HH:MM and cross-day MM/DD HH:MM in KST', () => {
  assert.equal(formatResetKst('2026-12-17T00:57:27Z', { nowMs: NOW_MS }), '09:57');
  assert.equal(formatResetKst('2026-12-21T23:47:11.000Z', { nowMs: NOW_MS }), '12/22 08:47');
  assert.equal(formatResetKst('2026-12-21T23:47:11.000Z', { nowMs: NOW_MS, dateStyle: 'date' }), '12/22');
  assert.equal(formatResetKst('', { nowMs: NOW_MS }), '');
});

test('renderBlockBar and quotaColorToken reflect thresholds', () => {
  assert.equal(renderBlockBar(26, 6), '██░░░░');
  assert.equal(renderBlockBar(93, 6), '██████');
  assert.equal(renderBlockBar(62, 6), '████░░');
  assert.equal(quotaColorToken(93), 'success');
  assert.equal(quotaColorToken(26), 'warning');
  assert.equal(quotaColorToken(12), 'error');
});

test('renderQuotaLines renders top divider + AC-2 block bar + KST reset dates across widths', () => {
  const quota = {
    gpt: { plan: 'Pro', windows: [{ label: '7d', remainingPct: 26, resetsAt: '2026-12-21T23:47:11.000Z' }] },
    gemini: {
      fiveHour: { remainingPct: 93, resetsAt: '2026-12-17T00:57:27Z' },
      weekly: { remainingPct: 62, resetsAt: '2026-12-19T19:14:04Z' },
    },
    claude: {
      fiveHour: { remainingPct: 80, resetsAt: '2026-12-17T01:30:00Z' },
      weekly: { remainingPct: 97, resetsAt: '2026-12-23T02:00:00Z' },
    },
  };
  const theme = { fg: (token, text) => `<${token}>${text}</${token}>` };

  const extraWide = renderQuotaLines(quota, { columns: 155, theme, nowMs: NOW_MS });
  assert.equal(extraWide.length, 2);
  assert.match(extraWide[0], /<accent>사용 한도<\/accent>/);
  assert.equal(width(extraWide[0].replace(/<\/?[a-z]+>/g, '')), 154);
  assert.match(extraWide[1], /<warning>██░░░░<\/warning>/);
  assert.match(extraWide[1], /12\/22 08:47/);
  assert.doesNotMatch(extraWide[1], /09:57/);
  assert.match(extraWide[1], /12\/20 04:14/);
  assert.match(extraWide[1], /Claude/);
  assert.match(extraWide[1], /97%/);
  assert.match(extraWide[1], /12\/23 11:00/);
  assert.doesNotMatch(extraWide[1], /5h|10:30|80%/);

  const wide = renderQuotaLines(quota, { columns: 106, theme, nowMs: NOW_MS });
  assert.equal(wide.length, 2);
  assert.match(wide[1], /12\/22/);
  assert.match(wide[1], /12\/20/);
  assert.match(wide[1], /12\/23/);
  assert.doesNotMatch(wide[1], /09:57|5h|10:30/);
  assert.match(wide[1], /[█░]{5,6}/);

  for (const cols of [120, 100, 88, 72]) {
    const plain = renderQuotaLines(quota, { columns: cols, nowMs: NOW_MS });
    assert.equal(plain.length, 2);
    assert.ok(width(stripVTControlCharacters(plain[0])) <= cols);
    assert.ok(width(stripVTControlCharacters(plain[1])) <= cols);
    assert.match(plain[1], /│/);
    assert.doesNotMatch(plain[1], /09:57|5h|10:30/);
    if (cols >= 88) {
      const bars = stripVTControlCharacters(plain[1]).match(/[█░]{4,6}/g) || [];
      assert.equal(bars.length, 3, `expected 3 block bars at ${cols} cols, got: ${plain[1]}`);
    }
  }

  const claudeFiveHourOnly = renderQuotaLines({
    claude: { fiveHour: { remainingPct: 80, resetsAt: '2026-12-17T01:30:00Z' } },
  }, { columns: 100, nowMs: NOW_MS });
  assert.match(claudeFiveHourOnly[1], /Claude 5h .*80%.*10:30/);
});

test('createQuotaPoller polls both sources, deduplicates updates, and cleans up on dispose', async () => {
  const updates = [];
  let execCalls = 0;
  const poller = createQuotaPoller({
    agentDir: 'C:/fake-agent',
    env: { AGY_BIN: 'agy.exe' },
    intervalMs: 0,
    now: () => NOW_MS,
    readFile: async () => JSON.stringify({
      accounts: {
        'chatgpt-subscription/default': {
          plan: 'pro',
          windows: [{ id: 'codex:primary', label: '7d', usedPercent: 74, resetsAt: '2026-12-21T23:47:11.000Z' }],
        },
      },
    }),
    execFileFn: async () => {
      execCalls += 1;
      return {
        stdout: JSON.stringify({
          response: 'Gemini Models\tFive Hour Limit Remaining\t93%\t2026-12-17T00:57:27Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\n',
        }),
      };
    },
    onUpdate: q => updates.push(q),
  });

  await poller.pollOnce({ forceAgy: true });
  await poller.pollOnce({ forceAgy: true });
  assert.equal(execCalls, 2);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].gpt.windows[0].remainingPct, 26);
  assert.equal(updates[0].gemini.fiveHour.remainingPct, 93);
  assert.equal(updates[0].claude.weekly.remainingPct, 100);
  poller.dispose();
});

test('createQuotaPoller caches agy binary lookup and recovers from hung execFile via hard timeout guard', async () => {
  let existsChecks = 0;
  let execCalls = 0;
  let firstSignal = null;
  let scheduledFn = null;
  let clearedCount = 0;
  const timers = new Map();
  let nextId = 1;

  const poller = createQuotaPoller({
    agentDir: 'C:/fake-agent',
    env: { PATH: 'C:/fake-bin' },
    intervalMs: 0,
    timeoutMs: 6_000,
    now: () => NOW_MS,
    readFile: async () => { throw new Error('no gpt'); },
    exists: path => {
      existsChecks += 1;
      return String(path).endsWith('agy.exe');
    },
    setTimeout: (fn, _ms) => {
      const id = nextId++;
      scheduledFn = () => {
        timers.delete(id);
        fn();
      };
      timers.set(id, scheduledFn);
      return id;
    },
    clearTimeout: id => {
      if (timers.delete(id)) clearedCount += 1;
    },
    execFileFn: (_bin, _args, { signal }) => {
      execCalls += 1;
      if (execCalls === 1) {
        firstSignal = signal;
        return new Promise(() => {});
      }
      return Promise.resolve({
        stdout: JSON.stringify({
          response: 'Claude and GPT models\tWeekly Limit Remaining\t88%\t\n',
        }),
      });
    },
  });

  const hungPoll = poller.pollOnce({ forceAgy: true });
  await Promise.resolve();
  assert.equal(existsChecks, 1);
  assert.equal(timers.size, 1);
  assert.equal(firstSignal.aborted, false);

  scheduledFn();
  const firstResult = await hungPoll;
  assert.equal(firstSignal.aborted, true);
  assert.equal(firstResult, null);

  // Subsequent poll must not be deadlocked by inFlight and must reuse cached agy binary
  const secondResult = await poller.pollOnce({ forceAgy: true });
  assert.equal(existsChecks, 1);
  assert.equal(execCalls, 2);
  assert.equal(secondResult.claude.weekly.remainingPct, 88);
  assert.equal(timers.size, 0);
  assert.ok(clearedCount >= 1);
  poller.dispose();
});

test('createSummarySurface renders quota lines even when docked side-panel hides summary', () => {
  const widgets = new Map();
  let renders = 0;
  const host = { terminal: { columns: 100, rows: 30 }, requestRender() { renders += 1; } };
  const ui = {
    setWidget: (key, factory) => widgets.set(key, factory ? factory(host) : undefined),
    setStatus: () => {},
    setFooter: () => {},
  };
  const surface = createSummarySurface({
    ctx: { ui },
    config: { preset: 'side-panel', docked: true },
    language: 'ko',
    now: () => NOW_MS,
  });
  const comp = widgets.get('tui-modes-summary');
  assert.deepEqual(comp.render(100), []);
  surface.updateQuota({
    gpt: { plan: 'Pro', windows: [{ label: '7d', remainingPct: 26, resetsAt: '2026-12-21T23:47:11.000Z' }] },
    gemini: { fiveHour: { remainingPct: 93, resetsAt: '2026-12-17T00:57:27Z' } },
    claude: { weekly: { remainingPct: 100, resetsAt: '' } },
  });
  const lines = comp.render(100);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /사용 한도/);
  assert.match(lines[1], /GPT.*26%.*12\/22/);
  assert.match(lines[1], /Gemini.*09:57/);
  assert.ok(renders >= 2);
  surface.dispose();
});
