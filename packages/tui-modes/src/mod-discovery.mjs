import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPlainObject } from './slot-values.mjs';

const FS_ACCESS_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);

export const defaultLoadModule = filePath => import(pathToFileURL(filePath).href);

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

async function importDiscoveredDescriptor({ stem, filePath, signal, loadModule, apiVersion, isDisposed, disposeAborted, onLoadError }) {
  let modNs;
  try {
    modNs = await loadModule(filePath);
  } catch (error) {
    if (isDisposed() || signal?.aborted) return { aborted: true };
    return { quarantined: onLoadError(stem, error) };
  }
  let raw = modNs !== null && typeof modNs === 'object' ? (modNs.default ?? modNs.mod) : undefined;
  if (isDisposed() || signal?.aborted) {
    disposeAborted(stem, raw);
    return { aborted: true };
  }
  if (typeof raw === 'function') {
    try {
      raw = await raw({ apiVersion, id: stem });
    } catch (error) {
      if (isDisposed() || signal?.aborted) return { aborted: true };
      return { quarantined: onLoadError(stem, error) };
    }
    if (isDisposed() || signal?.aborted) {
      disposeAborted(stem, raw);
      return { aborted: true };
    }
  }
  return { raw };
}

export async function discoverTrustedMods(hostOps, { agentDir, config, trustedMods, signal } = {}) {
  const {
    apiVersion, idPattern, loadModule, validateDescriptor, registerMod,
    isDisposed, isQuarantined, hasActiveMod, onLoadError, disposeAborted,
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
    if (isQuarantined(stem) || hasActiveMod(stem)) {
      result.skipped.push(entry.name);
      continue;
    }
    const filePath = join(modsDir, entry.name);
    if (!(await isContainedRegularFile(modsRootReal, filePath))) {
      recordWarning(`skipping mod "${entry.name}" outside trusted directory.`);
      result.skipped.push(entry.name);
      continue;
    }
    const outcome = await importDiscoveredDescriptor({
      stem, filePath, signal, loadModule, apiVersion, isDisposed, disposeAborted, onLoadError,
    });
    if (outcome.aborted) break;
    if (outcome.quarantined) {
      result.quarantined.push(stem);
      continue;
    }
    if (isDisposed() || signal?.aborted) {
      disposeAborted(stem, outcome.raw);
      break;
    }
    const checked = validateDescriptor(outcome.raw);
    if (!checked.ok || checked.descriptor.id !== stem) {
      const detail = checked.ok ? `exported id "${checked.descriptor.id}" does not match "${stem}".` : checked.errors.join(' ');
      recordWarning(`rejected mod file "${entry.name}": ${detail}`);
      result.skipped.push(entry.name);
      continue;
    }
    if (hasActiveMod(stem)) {
      disposeAborted(stem, checked.descriptor);
      result.skipped.push(entry.name);
      continue;
    }
    if (registerMod(checked.descriptor).ok) result.loaded.push(stem);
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
