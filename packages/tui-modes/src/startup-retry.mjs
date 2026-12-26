export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_STARTUP_MAX_RETRIES = 2;
export const DEFAULT_STARTUP_RETRY_DELAYS_MS = Object.freeze([1_000, 3_000]);

function positiveTimeout(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeRetries(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function retryDelays(value) {
  if (!Array.isArray(value) || value.length === 0) return DEFAULT_STARTUP_RETRY_DELAYS_MS;
  const parsed = value.filter(ms => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0);
  return parsed.length > 0 ? Object.freeze(parsed) : DEFAULT_STARTUP_RETRY_DELAYS_MS;
}

export function resolveStartupPolicy(options = {}) {
  const delays = retryDelays(options.startupRetryDelaysMs);
  return Object.freeze({
    timeoutMs: positiveTimeout(options.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS),
    maxRetries: nonNegativeRetries(options.startupMaxRetries, DEFAULT_STARTUP_MAX_RETRIES),
    retryDelaysMs: delays,
    scheduleTimeout: typeof options.setTimeout === 'function' ? options.setTimeout : globalThis.setTimeout,
    cancelTimeout: typeof options.clearTimeout === 'function' ? options.clearTimeout : globalThis.clearTimeout,
    retryDelayFor(attempt) {
      return delays[Math.min(Math.max(0, attempt), delays.length - 1)] ?? 0;
    },
  });
}

export function createStartupTimers(policy) {
  let deadline = null;
  let retry = null;

  function clearDeadline() {
    if (deadline === null) return;
    const handle = deadline;
    deadline = null;
    policy.cancelTimeout(handle);
  }

  function clearRetry() {
    if (retry === null) return;
    const handle = retry;
    retry = null;
    policy.cancelTimeout(handle);
  }

  function armDeadline(onTimeout) {
    clearDeadline();
    deadline = policy.scheduleTimeout(() => {
      deadline = null;
      onTimeout();
    }, policy.timeoutMs);
  }

  function scheduleRetry(attempt, onRetry) {
    clearRetry();
    retry = policy.scheduleTimeout(() => {
      retry = null;
      onRetry();
    }, policy.retryDelayFor(attempt));
  }

  function cancelAll() {
    clearDeadline();
    clearRetry();
  }

  return {
    armDeadline,
    clearDeadline,
    scheduleRetry,
    clearRetry,
    cancelAll,
    get activeTimers() {
      return Number(deadline !== null) + Number(retry !== null);
    },
  };
}

export async function raceAttemptWithDeadline({ mount, signal, timers, isCurrent }) {
  const gate = Promise.withResolvers();
  const onAbort = () => gate.resolve({ status: 'aborted' });
  if (signal.aborted) return { status: 'aborted' };
  signal.addEventListener('abort', onAbort, { once: true });
  timers.armDeadline(() => {
    if (isCurrent()) gate.resolve({ status: 'timeout' });
  });
  try {
    const settled = Promise.resolve().then(mount).then(
      result => ({ status: 'settled', result }),
      error => ({ status: 'rejected', error }),
    );
    return await Promise.race([settled, gate.promise]);
  } finally {
    timers.clearDeadline();
    signal.removeEventListener('abort', onAbort);
  }
}

export function exhaustedStartupWarning(outcome, formatReason) {
  if (outcome.status === 'timeout') {
    return 'TUI modes startup timed out after retries; reload to retry.';
  }
  const detail = outcome.status === 'rejected'
    ? formatReason(outcome.error)
    : outcome.result?.error;
  return detail
    ? `TUI modes startup failed after retries (${detail}); reload to retry.`
    : 'TUI modes startup failed after retries; reload to retry.';
}

export function createStartupRunner({ policy, executeAttempt, onExhausted }) {
  const timers = createStartupTimers(policy);
  let active = null;

  function notifyExhausted(outcome, context) {
    return Promise.resolve().then(() => onExhausted(outcome, context)).catch(() => {});
  }

  function cancel() {
    timers.cancelAll();
    const current = active;
    active = null;
    if (!current) return Promise.resolve();
    return current.dispose();
  }

  async function run({ isCurrent, context, attempt = 0 }) {
    if (!isCurrent()) return;
    const controller = new AbortController();
    const { signal } = controller;
    const attemptCurrent = () => isCurrent() && !signal.aborted;
    let entry = null;
    const retire = async () => {
      controller.abort();
      if (!entry) return;
      const target = entry;
      entry = null;
      try {
        await target.dispose().catch(() => {});
      } finally {
        if (active === target) active = null;
      }
    };

    let outcome;
    try {
      const handle = await executeAttempt({ context, signal, isCurrent: attemptCurrent, attempt });
      if (!handle || !isCurrent()) {
        controller.abort();
        if (handle) {
          try { handle.afterAttempt?.(); } catch {}
          try { await handle.dispose(); } catch {}
        }
        return;
      }
      let disposal = null;
      entry = {
        live: handle.live,
        dispose() {
          if (!disposal) {
            controller.abort();
            try {
              disposal = Promise.resolve(handle.dispose());
            } catch (error) {
              disposal = Promise.reject(error);
            }
          }
          return disposal;
        },
      };
      active = entry;
      try {
        outcome = await raceAttemptWithDeadline({
          mount: handle.mount,
          signal,
          timers,
          isCurrent: attemptCurrent,
        });
      } finally {
        handle.afterAttempt?.();
      }
      if (!isCurrent()) {
        await retire();
        return;
      }
      if (outcome.status === 'settled' && outcome.result?.mounted) {
        try {
          await handle.onMounted?.();
          if (!isCurrent()) {
            handle.onMountRollback?.();
            await retire();
          }
          return;
        } catch (error) {
          handle.onMountRollback?.();
          outcome = { status: 'rejected', error };
        }
      }
    } catch (error) {
      outcome = { status: 'rejected', error };
    }

    if (!isCurrent()) {
      await retire();
      return;
    }
    if (outcome.status === 'aborted' ||
      (outcome.status === 'settled' && (outcome.result?.stale || outcome.result?.disposed))) {
      await retire();
      return;
    }
    await retire();
    if (!isCurrent()) return;
    if (attempt < policy.maxRetries) {
      timers.scheduleRetry(attempt, () => {
        if (!isCurrent()) return;
        void run({ isCurrent, context, attempt: attempt + 1 })
          .catch(error => (isCurrent() ? notifyExhausted({ status: 'rejected', error }, context) : undefined))
          .catch(() => {});
      });
      return;
    }
    return notifyExhausted(outcome, context);
  }

  return {
    run,
    cancel,
    get hasActiveWork() { return active !== null || timers.activeTimers > 0; },
    get activeTimers() { return (active?.live?.activeTimers ?? 0) + timers.activeTimers; },
    get activeListeners() { return active?.live?.activeListeners ?? 0; },
  };
}
