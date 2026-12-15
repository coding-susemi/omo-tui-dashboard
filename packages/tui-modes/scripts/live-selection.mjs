import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSidePanel } from '../src/panel.mjs';

// Run the SDK's real selection and layout code with an in-memory clipboard.
// The companion ConPTY run exercises the actual host but never writes OS data.
export async function verifySelection(runtime) {
  const entry = join(runtime, 'node_modules/@earendil-works/pi-tui/dist/index.js');
  const { TuiAltScreen, ScrollView, VStack, stripTerminalSequences } = await import(pathToFileURL(entry));
  const terminal = {
    columns: 160, rows: 44, start(input) { this.send = input; },
    write() {}, hideCursor() {}, showCursor() {}, stop() {},
  };
  let copied;
  const tui = new TuiAltScreen(terminal, false, undefined, {
    mouse: true, copyOnSelect: false, copySelection(text) { copied = text; return true; },
  });
  const document = {
    focused: false, handleInput() {}, invalidate() {},
    render: width => Array.from({ length: 80 }, (_, i) => `Chat ${i} 한글 ${width}`),
  };
  const transcript = new ScrollView(document, { primary: true, follow: 'end' });
  const viewport = () => new VStack([{ component: transcript, basis: 0, grow: 1 }]);
  const original = viewport();
  tui.setLayoutRoot(original);
  tui.setFocus(document);
  tui.start();
  const pi = Object.assign(new EventEmitter(), { events: new EventEmitter() });
  const panel = createSidePanel({ pi, tui, snapshotGetter: () => ({ sessionId: 'test' }) });
  function draw() {
    tui.renderNow();
    assert.equal(tui.getFocusedComponent(), document);
    return stripTerminalSequences(tui.getScreenLines()[21]);
  }
  async function drag(start, end) {
    terminal.send(`\x1b[<0;${start}M`);
    terminal.send(`\x1b[<32;${end}M`);
    terminal.send(`\x1b[<0;${end}m`);
    assert.ok(await tui.copyActiveSelectionToClipboard());
    return copied;
  }
  try {
    panel.toggle(true);
    assert.match(draw(), /한글 86 .*┣━+╋━+$/u);
    const chat = await drag('1;5', '137;6');
    assert.equal(chat, 'Chat 40 한글 86\nChat 41 한글 86');
    const todo = await drag('89;1', '150;1');
    assert.match(todo, /^Todo /);
    assert.doesNotMatch(todo, /Chat|Collab/);

    // Senpi keeps its TUI reference across renderer replacements.
    const next = viewport();
    tui.setLayoutRoot(next);
    panel.toggle(true);
    assert.match(draw(), /┣━+╋━+$/u);
    panel.toggle(false);
    assert.equal(tui.getMountedRoots()[0], next);
    assert.match(draw(), /한글 160/);
    panel.toggle(true);
    tui.setLayoutRoot(original);
    panel.refresh();
    assert.match(draw(), /┣━+╋━+$/u);
    const foreign = new VStack([]);
    tui.setLayoutRoot(foreign);
    panel.dispose();
    assert.equal(tui.getMountedRoots()[0], foreign);
    return { chat, todo, focusPreserved: true, rootReplacement: true };
  } finally {
    panel.dispose();
    tui.stop({ preserveScreen: true });
  }
}
