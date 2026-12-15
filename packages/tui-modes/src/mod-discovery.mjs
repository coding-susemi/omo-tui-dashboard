import { hash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileActivation } from './mod-activation.mjs';
import { isPlainObject } from './slot-values.mjs';

const FS_ACCESS_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);
const objectRevisions = new WeakMap();
const claimedObjects = new WeakSet();

export async function defaultLoadModule(filePath) {
  const url = pathToFileURL(await realpath(filePath));
  // The content namespace identifies the revision, not a reusable live instance.
  const bytes = await readFile(filePath);
  url.hash = hash('sha256', bytes);
  const namespace = await import(url.href);
  const exported = namespace.default ?? namespace.mod;
  if (isPlainObject(exported) && typeof exported.dispose === 'function' && !objectRevisions.has(namespace)) {
    objectRevisions.set(namespace, { href: url.href, source: bytes.toString('utf8'), pending: new WeakSet() });
  }
  return namespace;
}

function hasFsCode(error, codes) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.has(error.code);
}

async function isContainedRegularFile(rootReal, filePath) {
  try {
    const fileReal = await realpath(filePath);
    const rel = relative(rootReal, fileReal);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && (await stat(fileReal)).isFile();
  } catch (error) {
    if (hasFsCode(error, FS_ACCESS_CODES)) return false;
    throw error;
  }
}

async function importDiscoveredDescriptor(hostOps, { stem, filePath, previous, signal }) {
  const { loadModule, apiVersion, isDisposed, disposeAborted, onLoadError, activeSource, recordWarning, errorReason } = hostOps;
  function failed(error) {
    if (isDisposed() || signal?.aborted) return { aborted: true };
    if (previous !== activeSource(stem)) return { skipped: true };
    if (!previous) return { quarantined: onLoadError(stem, error) };
    recordWarning(`could not refresh mod "${stem}": ${errorReason(error)}`);
    return { skipped: true };
  }
  let modNs;
  try {
    modNs = await loadModule(filePath);
  } catch (error) {
    hostOps.rejectedByPath.delete(filePath);
    return failed(error);
  }
  if (loadModule === defaultLoadModule) {
    if (hostOps.rejectedByPath.get(filePath) === modNs) return { skipped: true };
    hostOps.rejectedByPath.delete(filePath);
  }
  if (previous && previous.namespace === modNs) return { skipped: true };
  let raw = modNs !== null && typeof modNs === 'object' ? (modNs.default ?? modNs.mod) : undefined;
  const revision = objectRevisions.get(modNs);
  if (revision) {
    // Each disposable singleton belongs to one activation, even if that activation
    // is cancelled. Factories already provide a fresh descriptor per activation.
    if (revision.pending.has(hostOps) || activeSource(stem)?.namespace === modNs) return { skipped: true };
    revision.pending.add(hostOps);
    try {
      if (claimedObjects.has(raw)) {
        revision.activation ??= compileActivation(revision);
        const activate = await revision.activation;
        raw = (await activate()).descriptor;
      }
      if (claimedObjects.has(raw)) return failed(new TypeError('mod re-exported a previously owned descriptor'));
      claimedObjects.add(raw);
    } catch (error) {
      return failed(error);
    } finally {
      revision.pending.delete(hostOps);
    }
  }
  if (isDisposed() || signal?.aborted) {
    disposeAborted(stem, raw);
    return { aborted: true };
  }
  if (typeof raw === 'function') {
    try {
      raw = await raw({ apiVersion, id: stem });
    } catch (error) {
      return failed(error);
    }
    if (isDisposed() || signal?.aborted) {
      disposeAborted(stem, raw);
      return { aborted: true };
    }
  }
  return { raw, namespace: modNs };
}

export async function discoverTrustedMods(hostOps, { agentDir, config, trustedMods, signal } = {}) {
  const {
    idPattern, loadModule, validateDescriptor, registerMod, unregisterMod, activeSource,
    isDisposed, isQuarantined, hasActiveMod, disposeAborted,
    recordWarning, getWarningCount, sliceWarnings, errorReason,
  } = hostOps;

  const result = { loaded: [], skipped: [], quarantined: [], warnings: [] };
  if (isDisposed() || signal?.aborted || typeof agentDir !== 'string' || agentDir.length === 0) return result;

  const rawTrusted = Array.isArray(trustedMods) ? trustedMods : (Array.isArray(config?.trustedMods) ? config.trustedMods : []);
  const trustedSet = new Set(rawTrusted.filter(id => typeof id === 'string' && idPattern.test(id)));
  const modsDir = join(resolve(agentDir), 'tui-mods');
  const warnStart = getWarningCount();

  let entries;
  try {
    entries = await readdir(modsDir, { withFileTypes: true });
  } catch (error) {
    if (!hasFsCode(error, new Set(['ENOENT']))) {
      recordWarning(`could not read trusted mods directory "${modsDir}": ${errorReason(error)}`);
    }
    return { ...result, warnings: sliceWarnings(warnStart) };
  }

  let modsRootReal = modsDir;
  try {
    modsRootReal = await realpath(modsDir);
  } catch (error) {
    if (!hasFsCode(error, FS_ACCESS_CODES)) throw error;
  }

  const candidates = entries
    .filter(entry => entry.name.endsWith('.mjs') && (entry.isFile() || entry.isSymbolicLink()))
    .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));

  for (const entry of candidates) {
    if (isDisposed() || signal?.aborted) break;
    const stem = entry.name.slice(0, -4);
    if (!idPattern.test(stem) || !trustedSet.has(stem)) {
      recordWarning(`skipping untrusted mod "${entry.name}" (not in config.trustedMods).`);
      result.skipped.push(entry.name);
      continue;
    }
    const filePath = join(modsDir, entry.name);
    const previous = activeSource(stem);
    if (isQuarantined(stem) || (hasActiveMod(stem) && previous?.filePath !== filePath)) {
      result.skipped.push(entry.name);
      continue;
    }
    if (!(await isContainedRegularFile(modsRootReal, filePath))) {
      recordWarning(`skipping mod "${entry.name}" outside trusted directory.`);
      result.skipped.push(entry.name);
      continue;
    }
    if (isDisposed() || signal?.aborted) break;
    const outcome = await importDiscoveredDescriptor(hostOps, { stem, filePath, previous, signal });
    if (outcome.aborted) break;
    if (outcome.skipped || 'quarantined' in outcome) {
      if (outcome.quarantined) result.quarantined.push(stem);
      else result.skipped.push(entry.name);
      continue;
    }
    if (isDisposed() || signal?.aborted) {
      disposeAborted(stem, outcome.raw);
      break;
    }
    const checked = validateDescriptor(outcome.raw);
    if (!checked.ok || checked.descriptor.id !== stem) {
      // A direct descriptor is fixed for this revision; a factory can return a different result next time.
      if (loadModule === defaultLoadModule && isPlainObject(outcome.namespace.default ?? outcome.namespace.mod)) {
        hostOps.rejectedByPath.set(filePath, outcome.namespace);
      }
      const detail = checked.ok ? `exported id "${checked.descriptor.id}" does not match "${stem}".` : checked.errors.join(' ');
      recordWarning(`rejected mod file "${entry.name}": ${detail}`);
      disposeAborted(stem, outcome.raw);
      result.skipped.push(entry.name);
      continue;
    }
    // Only replace the file registration we observed before awaiting the import.
    const current = activeSource(stem);
    if (current !== previous || (hasActiveMod(stem) && !previous)) {
      if (current?.descriptor !== outcome.raw) disposeAborted(stem, checked.descriptor);
      result.skipped.push(entry.name);
      continue;
    }
    if (previous) unregisterMod(stem);
    const source = loadModule === defaultLoadModule ? { filePath, namespace: outcome.namespace, descriptor: outcome.raw } : undefined;
    if (registerMod(checked.descriptor, source).ok) result.loaded.push(stem);
    else {
      if (isPlainObject(checked.descriptor) && typeof checked.descriptor.dispose === 'function') {
        disposeAborted(stem, checked.descriptor);
      }
      result.skipped.push(entry.name);
    }
  }
  result.warnings.push(...sliceWarnings(warnStart));
  return result;
}
