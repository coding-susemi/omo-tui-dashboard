import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const palette = [0, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5,
  0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff];
function rgb(index) {
  if (index < 16) return palette[index];
  if (index >= 232) return (8 + (index - 232) * 10) * 0x010101;
  const cube = [0, 95, 135, 175, 215, 255];
  const i = index - 16;
  return cube[Math.floor(i / 36)] * 65536 + cube[Math.floor(i / 6) % 6] * 256 + cube[i % 6];
}

// pi-pty exposes text via snapshot(), but SGR and wide-cell occupancy
// live on the underlying @xterm/headless grid. Never infer style from text.
export function captureCells(root, name, { cols, rows, cell }) {
  const out = [`${cols}\t${rows}`];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const c = cell(x, y);
      if (!c.getWidth()) continue;
      const fg = c.isFgDefault() ? 0xe5e5e5 : c.isFgRGB() ? c.getFgColor() : rgb(c.getFgColor());
      const bg = c.isBgDefault() ? 0x111111 : c.isBgRGB() ? c.getBgColor() : rgb(c.getBgColor());
      const colors = c.isInverse() ? [bg, fg] : [fg, bg];
      const style = [c.isBold(), c.isItalic(), c.isDim(), c.isStrikethrough(), c.isUnderline(), c.isInvisible()]
        .reduce((mask, flag, bit) => flag ? mask | (1 << bit) : mask, 0);
      out.push([x, y, c.getWidth(), ...colors, style, c.getChars()].join('\t'));
    }
  }
  writeFileSync(join(root, name + '.cells'), out.join('\n'));
}

export function rasterize({ fixture, evidence, result }) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    fileURLToPath(new URL('live-grid.ps1', import.meta.url)), fixture.root, evidence],
  { timeout: 60000, cwd: fixture.root, windowsHide: true });
  for (const { name, cols, rows } of result.frames) {
    const png = readFileSync(join(evidence, name + '.png'));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), cols * 10);
    assert.equal(png.readUInt32BE(20), rows * 22);
  }
}
