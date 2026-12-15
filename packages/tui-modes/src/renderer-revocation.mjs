function revocationWarning(reason, sorted) {
  const list = sorted.join(', ');
  return reason === 'daemon'
    ? `tui-modes: OMO_TOOLS_VIA_DAEMON added (${list}); host cannot unregister overrides. Stale executors fail-closed; run /reload for daemon routing.`
    : `tui-modes: builtinToolRenderers="${reason}"; host cannot unregister (${list}). Stale executors fail-closed; run /reload to restore bootstrapRuntime tools.`;
}

export function revokeManagedTools({ pi, hostState, names, reason, warnings, onWarning }) {
  const records = hostState.registeredTools;
  const retiring = reason === 'failed' || reason === 'disposed';
  if (retiring) {
    hostState.disposed = true;
    hostState.callbacks = { getEnv: hostState.callbacks.getEnv };
  }
  const revoked = [], unrevokable = [];

  // Close every local handle before unregisterTool can re-enter or throw.
  for (const name of names ?? records.keys()) {
    const record = records.get(name);
    if (!record) continue;
    if (reason !== 'disposed' || record.revokedReason === null) record.revokedReason = reason;
    record.guard?.clearAll();
    if (record.registered) revoked.push(name);
  }
  // A retry must never reactivate a definition from a failed mount.
  if (reason === 'failed') records.clear();
  if (typeof pi.unregisterTool === 'function') {
    for (const name of revoked) records.delete(name);
    const failures = [];
    for (const name of revoked) {
      try {
        pi.unregisterTool(name);
      } catch (error) {
        failures.push({ name, error });
      }
    }
    if (failures.length) {
      const message = `tui-modes: unregisterTool failed for ${failures.map(f => f.name).join(', ')}; stale executors revoked.`;
      if (reason !== 'failed') throw new AggregateError(failures.map(f => f.error), message);
      onWarning?.(message);
    }
  } else if (!retiring && revoked.length) {
    unrevokable.push(...revoked);
    const sorted = [...unrevokable].sort();
    const key = `${reason}:${sorted.join(',')}`;
    if (hostState.lastRevocationKey !== key) {
      hostState.lastRevocationKey = key;
      const message = revocationWarning(reason, sorted);
      warnings.push(message);
      onWarning?.(message);
    }
  }
  return { revoked, unrevokable };
}
