#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE = [
  'Usage: node install-mod.mjs [--agent-dir PATH] [--lang en|ko|zh-cn] [--dry-run] [--json]',
  '',
  'Installs omo-herdr-dashboard into an OmO / Senpi agent directory without npm registry access.',
].join('\n');

function ensureNodeVersion() {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (!Number.isInteger(major) || major < 24) {
    console.error(`Error: Node.js >= 24 is required (detected ${process.version}).`);
    process.exit(1);
  }
}

function resolvePackageRoot(scriptDir) {
  if (existsSync(join(scriptDir, 'dist', 'install.mjs'))) return scriptDir;
  const parent = resolve(scriptDir, '..');
  if (existsSync(join(parent, 'scripts', 'build.mjs'))) return parent;
  throw new Error(`Cannot locate dist/install.mjs or scripts/build.mjs from ${scriptDir}`);
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true, json: false, passThrough: [] };
  const json = argv.includes('--json');
  const passThrough = argv.filter(arg => arg !== '--json');
  return { help: false, json, passThrough };
}

async function main() {
  ensureNodeVersion();
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = resolvePackageRoot(scriptDir);
  const distInstaller = join(root, 'dist', 'install.mjs');
  if (!existsSync(distInstaller)) {
    const buildScript = join(root, 'scripts', 'build.mjs');
    if (!existsSync(buildScript)) throw new Error('Missing prebuilt dist/install.mjs and scripts/build.mjs.');
    execFileSync(process.execPath, [buildScript], { cwd: root, stdio: 'inherit' });
  }
  const { install } = await import(pathToFileURL(distInstaller).href);
  const result = await install(parsed.passThrough);
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const mode = result.installed ? 'Installed' : 'Dry-run plan';
  console.log(`${mode}: omo-herdr-dashboard`);
  console.log(`  Extension:   ${result.extension}`);
  console.log(`  Integration: ${result.integration}`);
  console.log(`  Language:    ${result.language}`);
  if (result.backup) console.log(`  Backup:      ${result.backup}`);
  console.log('  Next:        Restart or /reload your OmO/Senpi session, then press Alt+O or run /dashboard');
}

try {
  await main();
} catch (error) { // no-excuse-ok: catch
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Install failed: ${message}`);
  process.exit(1);
}
