#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseOutDir(argv) {
  let outDir = join(root, 'release');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out-dir requires a path');
      outDir = resolve(value);
      i++;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/package-mod-release.mjs [--out-dir PATH]');
      process.exit(0);
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return outDir;
}

async function collectFiles(absBase, zipPrefix) {
  const entries = (await readdir(absBase, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const absPath = join(absBase, entry.name);
    const zipPath = zipPrefix ? `${zipPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...await collectFiles(absPath, zipPath));
    } else if (entry.isFile()) {
      const info = await stat(absPath);
      files.push({ absPath, zipPath, mtime: info.mtime });
    }
  }
  return files;
}

function dosTimestamp(date) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
  return { dosDate, dosTime };
}

function buildZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.zipPath, 'utf8');
    const raw = entry.data;
    const compressed = deflateRawSync(raw, { level: 9 });
    const checksum = crc32(raw) >>> 0;
    const { dosDate, dosTime } = dosTimestamp(entry.mtime);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    localChunks.push(local, compressed);
    centralChunks.push(central);
    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

async function main() {
  const outDir = parseOutDir(process.argv.slice(2));
  execFileSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });

  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const zipName = `${pkg.name}-v${pkg.version}-split.zip`;

  const fileList = [
    ...await collectFiles(join(root, 'dist'), 'dist'),
    ...await collectFiles(join(root, 'bin'), 'bin'),
    { absPath: join(root, 'package.json'), zipPath: 'package.json' },
    { absPath: join(root, 'LICENSE'), zipPath: 'LICENSE' },
    { absPath: join(root, 'THIRD-PARTY-NOTICES.md'), zipPath: 'THIRD-PARTY-NOTICES.md' },
    { absPath: join(root, 'README.md'), zipPath: 'README.md' },
    { absPath: join(root, 'INSTALL-ONECLICK.md'), zipPath: 'INSTALL-ONECLICK.md' },
    { absPath: join(root, 'scripts', 'install-mod.cmd'), zipPath: 'install-mod.cmd' },
    { absPath: join(root, 'scripts', 'install-mod.mjs'), zipPath: 'install-mod.mjs' },
  ];

  const entries = await Promise.all(fileList.map(async (item) => {
    const [data, info] = await Promise.all([
      readFile(item.absPath),
      item.mtime ? Promise.resolve({ mtime: item.mtime }) : stat(item.absPath),
    ]);
    return { zipPath: item.zipPath, data, mtime: info.mtime };
  }));

  const zipBuffer = buildZipBuffer(entries);
  const sha256 = createHash('sha256').update(zipBuffer).digest('hex');

  await mkdir(outDir, { recursive: true });
  const zipPath = join(outDir, zipName);
  const sumsPath = join(outDir, 'SHA256SUMS');
  await writeFile(zipPath, zipBuffer);
  await writeFile(sumsPath, `${sha256}  ${zipName}\n`, 'utf8');

  console.log(JSON.stringify({
    zipPath,
    sumsPath,
    sha256,
    bytes: zipBuffer.length,
    entries: entries.length,
  }, null, 2));
}

try {
  await main();
} catch (error) { // no-excuse-ok: catch
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Release packaging failed: ${message}`);
  process.exit(1);
}
