import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { captureCells } from './live-raster.mjs';

export function events(root) {
  const log = join(root, 'events.jsonl');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
}

export async function runHost(context, session, exercise, size = { cols: 144, rows: 36 }) {
  const { fixture, runtime, result, evidence } = context;
  const sdk = name => import(pathToFileURL(join(runtime, 'node_modules/@earendil-works', name, 'dist/index.js')));
  const { TerminalSession, TerminalScreen } = await sdk('pi-pty');
  const { visibleWidth } = await sdk('pi-tui');
  const { env, cwd, root } = fixture;
  const args = [join(runtime, 'dist/bundle/cli.js'), '--tui-mode', 'fullscreen', '--session', session,
    '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve', '--offline'];
  const terminal = new TerminalSession({ command: process.execPath, args, cwd, env, ...size, timeoutMs: 60000 });
  // xterm/headless here ships only Unicode 6 (🚀 = 1 cell), while the
  // fullscreen host and ConPTY use two. Set the provider before parsing
  // any bytes, including on the new terminal built for every resize.
  class HostScreen extends TerminalScreen {
    createTerminal(cols, rows) {
      const terminal = super.createTerminal(cols, rows);
      const unicode = terminal.unicode;
      unicode.register({
        version: 'pi-tui',
        wcwidth: code => code < 127 ? Number(code >= 32) : visibleWidth(String.fromCodePoint(code)),
        charProperties(code, previous) {
          const width = this.wcwidth(code);
          // xterm's packed width occupies bits 1–2; bit 0 joins the prior cell.
          return !width && (previous & 6) ? (previous & 6) | 1 : width << 1;
        },
      });
      unicode.activeVersion = 'pi-tui';
      return terminal;
    }
  }
  const screen = new HostScreen(size);
  const decoder = new StringDecoder();
  const updates = new EventEmitter();
  let ansi = '', failure;
  terminal.onData(chunk => {
    const data = decoder.write(chunk);
    ansi += data;
    screen.feed(data).then(() => updates.emit('paint'), error => {
      failure = error;
      updates.emit('paint');
    });
  });
  terminal.onExit(() => updates.emit('paint'));
  const host = { cwd, args, size, steps: [] };
  result.hosts.push(host);

  function send(keys) {
    host.steps.push({ keys, offset: ansi.length });
    const wrote = terminal.write(keys);
    assert.ok(wrote.ok, wrote.note);
  }

  async function resize(cols, rows) {
    host.steps.push({ cols, rows, offset: ansi.length });
    await screen.resize(cols, rows);
    const changed = terminal.resize(cols, rows);
    assert.ok(changed.ok, changed.note);
  }

  async function frame(name, predicate, action) {
    const start = ansi.length;
    if (typeof action === 'string') send(action);
    else await action?.();
    const signal = AbortSignal.timeout(12000);
    let view, error;
    try {
      for (;;) {
        await screen.flush();
        if (failure) throw failure;
        const snapshot = screen.snapshot();
        const { visibleGrid: lines, cols, rows } = snapshot;
        const buffer = screen.terminal.buffer.active;
        const cell = (x, y) => buffer.getLine(buffer.viewportY + y)?.getCell(x);
        const thumbAt = x => lines.some((_, i) => /[┃█]/u.test(cell(x, i)?.getChars()));
        view = { ...snapshot, lines, text: lines.join('\n'), cell, records: events(root),
          thumbAt, scrollbar: thumbAt(cols - 1) };
        if ((!action || ansi.length > start) && predicate(view)) break;
        if (terminal.exited) throw new Error(`Unexpected exit: ${JSON.stringify(terminal.exitResult)}`);
        await once(updates, 'paint', { signal });
      }
      assert.ok(view.lines.every(line => visibleWidth(line) <= view.cols), 'pi-tui width overflow');
    } catch (cause) {
      if (!(cause instanceof Error) || !view) throw cause;
      error = cause;
    }
    const { cols, rows, lines, text, scrollbar } = view;
    const base = join(evidence, name);
    writeFileSync(base + '.ansi', ansi);
    writeFileSync(base + '.txt', text + '\n');
    captureCells(root, name, view);
    const measured = Math.max(...lines.map(line => visibleWidth(line)));
    const frame = { name, cols, rows, visibleWidth: measured, scrollbar, marker: String(predicate),
      time: new Date().toISOString(), result: error ? 'FAIL' : 'PASS', error: error?.message };
    result.frames.push(frame);
    console.log(`${frame.result} ${name} ${cols}x${rows} width=${measured}`);
    if (error) throw new Error(`${name}: ${error.message}`, { cause: error });
    return view;
  }

  try {
    terminal.start();
    host.pid = terminal.pid;
    host.backend = result.backend = terminal.backend;
    assert.equal(host.backend, 'native', terminal.unavailableDiagnostic?.message);
    await exercise({ frame, resize, send, terminal, fixture });
  } finally {
    host.exit = await terminal.terminate({ graceMs: 2000, forcedGraceMs: 3000 });
    screen.dispose();
    assert.ok(host.exit, 'PTY did not terminate');
  }
}
