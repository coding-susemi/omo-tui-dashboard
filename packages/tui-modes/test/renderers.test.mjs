import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_TOOL_NAMES,
  TOOL_RENDER_PRESETS,
  createEntryRendererDispatch,
  createMessageRendererDispatch,
  createRendererDispatch,
  fitWidth,
  isComponent,
  sanitizeRenderText,
  visibleWidth,
} from '../src/renderers.mjs';

const deepFreeze = value => {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

const plainTheme = Object.freeze({ fg: (_token, text) => text, bold: text => text });

class FakeText {
  constructor(text, px = 0, py = 0) { this.text = text; this.px = px; this.py = py; this.invalidations = 0; }
  setText(next) { this.text = next; }
  invalidate() { this.invalidations += 1; }
  render() { return this.text.split('\n'); }
}

const toolFixtures = Object.freeze({
  read: { args: { path: 'src/app.mjs', offset: 1, limit: 10 }, result: { content: [{ type: 'text', text: 'l1\nl2\nl3\nl4\nl5' }], details: { truncation: { truncated: true, totalLines: 50 } } } },
  bash: { args: { command: 'npm test', timeout: 30 }, result: { content: [{ type: 'text', text: 'ok 1\nok 2\nok 3\nok 4' }], details: { exitCode: 0 } } },
  edit: { args: { path: 'src/a.mjs', edits: [{ oldText: 'a', newText: 'b' }] }, result: { content: [{ type: 'text', text: 'updated' }], details: { diff: '+added\n-removed' } } },
  write: { args: { path: 'src/new.mjs', content: 'a\nb\nc' }, result: { content: [{ type: 'text', text: 'line1\nline2' }], details: { bytes: 12 } } },
  find: { args: { pattern: '*.mjs', path: 'packages' }, result: { content: [{ type: 'text', text: 'a.mjs\nb.mjs\nc.mjs\nd.mjs' }], details: { count: 4 } } },
  grep: { args: { pattern: 'createModHost', path: 'packages', glob: '*.mjs' }, result: { content: [{ type: 'text', text: 'm1\nm2\nm3\nm4' }], details: { matches: 4 } } },
  ls: { args: { path: 'packages/tui-modes' }, result: { content: [{ type: 'text', text: 'src\ntest\nREADME.md\npackage.json' }], details: { entries: 4 } } },
  powershell: { args: { command: 'Get-ChildItem -Name', timeout: 15 }, result: { content: [{ type: 'text', text: 'one\ntwo\nthree\nfour' }], details: { exitCode: 0 } } },
});

test('all 8 built-in tools (incl. powershell) render across all 4 presets with expanded, isPartial, isError, TextCtor, and immutability', () => {
  assert.deepEqual(TOOL_RENDER_PRESETS, ['standard', 'minimal', 'compact', 'verbose']);
  assert.deepEqual(BUILTIN_TOOL_NAMES, ['read', 'bash', 'edit', 'write', 'find', 'grep', 'ls', 'powershell']);

  for (const toolName of BUILTIN_TOOL_NAMES) {
    const fixture = deepFreeze(structuredClone(toolFixtures[toolName]));
    let preset = 'standard';
    const dispatch = createRendererDispatch({ toolName, getPreset: () => preset, getRevision: () => 1 });

    const renderedByPreset = {};
    for (const mode of TOOL_RENDER_PRESETS) {
      preset = mode;
      const callComp = dispatch.renderCall(fixture.args, plainTheme, {});
      const resComp = dispatch.renderResult(fixture.result, { expanded: false, isPartial: false }, plainTheme, {});
      assert.equal(isComponent(callComp), true, `${toolName}/${mode} call`);
      assert.equal(isComponent(resComp), true, `${toolName}/${mode} result`);
      callComp.invalidate();
      resComp.invalidate();
      const callText = callComp.render(80).join('\n');
      const resText = resComp.render(80).join('\n');
      assert.ok(callText.length > 0, `${toolName}/${mode} call text`);
      renderedByPreset[mode] = resText;
    }

    assert.equal(renderedByPreset.minimal, '', `${toolName} minimal collapsed empty`);
    assert.ok(renderedByPreset.compact.length > 0 && !renderedByPreset.compact.includes('\n'), `${toolName} compact single-line`);
    assert.ok(renderedByPreset.standard.includes('\n') || toolName === 'write' || toolName === 'edit', `${toolName} standard preview`);
    assert.ok(renderedByPreset.verbose.includes('details:'), `${toolName} verbose details`);

    preset = 'minimal';
    const expandedMinimal = dispatch.renderResult(fixture.result, { expanded: true }, plainTheme, {}).render(80).join('\n');
    assert.ok(expandedMinimal.length > 0, `${toolName} minimal expanded reveals output`);

    const partialText = dispatch.renderResult(fixture.result, { isPartial: true }, plainTheme, {}).render(80).join('\n');
    assert.match(partialText, /\.\.\.$/);

    const errText = dispatch.renderResult({ content: [{ type: 'text', text: 'boom failed' }], isError: true }, { expanded: false }, plainTheme, {}).render(80).join('\n');
    assert.match(errText, /boom failed/);

    const withCtor = createRendererDispatch({ toolName, getPreset: () => 'standard', TextCtor: FakeText });
    const ctorComp = withCtor.renderCall(fixture.args, plainTheme, {});
    assert.equal(ctorComp instanceof FakeText, true);
  }
  const psCall = createRendererDispatch({ toolName: 'powershell', getPreset: () => 'standard' })
    .renderCall({ command: 'Write-Output 1' }, plainTheme, {}).render(80).join('\n');
  assert.match(psCall, /^PS> /);
});

test('CJK widths fit/wrap strictly within columns and strip controls, raw base64, and private payloads', () => {
  assert.equal(visibleWidth('한글AB'), 6);
  const fitted = fitWidth('한글 작업 필터 テスト', 10);
  assert.ok(visibleWidth(fitted) <= 10);

  const rawBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----';
  const dirtyText = `\x1b[31m한글\x07\u202e data:image/png;base64,${rawBase64} Bearer secretToken1234567890 sk-live1234567890abcdef password=supersecret ${pem} ${rawBase64}`;
  const cleaned = sanitizeRenderText(dirtyText);
  assert.doesNotMatch(cleaned, /\x1b|\x07|\u202e/);
  assert.equal(cleaned.includes(rawBase64), false);
  assert.equal(cleaned.includes('secretToken1234567890'), false);
  assert.equal(cleaned.includes('sk-live1234567890abcdef'), false);
  assert.equal(cleaned.includes('supersecret'), false);
  assert.equal(cleaned.includes('MIIEvQIBADAN'), false);

  const dispatch = createRendererDispatch({ toolName: 'read', getPreset: () => 'verbose' });
  const comp = dispatch.renderResult({
    content: [
      { type: 'image', mimeType: 'image/png', data: rawBase64 },
      { type: 'text', text: dirtyText },
    ],
    details: { authorization: 'Bearer topsecret1234567890', _private: 'hidden-val', raw: rawBase64, safeCount: 3 },
  }, { expanded: true }, plainTheme, {});
  const lines = comp.render(24);
  for (const line of lines) assert.ok(visibleWidth(line) <= 24, `overflow: ${line}`);
  const joined = lines.join('\n');
  assert.match(joined, /\[image: image\/png\]/);
  assert.equal(joined.includes(rawBase64), false);
  assert.equal(joined.includes('hidden-val'), false);
  assert.equal(joined.includes('topsecret1234567890'), false);
  assert.match(joined, /safeCount=3/);
});

test('WeakMap isolates context.state per renderer lane and lastComponent reuses only on exact slot/renderer/revision match', () => {
  let preset = 'off';
  let revision = 1;
  let activeMod = null;
  const seenStates = {};
  const seenLast = [];

  const makeTracked = (label, ctor) => (args, _theme, ctx) => {
    seenStates[label] = ctx.state;
    ctx.state.owner = label;
    ctx.state.count = (ctx.state.count ?? 0) + 1;
    seenLast.push({ label, reused: ctx.lastComponent !== undefined });
    if (ctx.lastComponent instanceof ctor) { ctx.lastComponent.setText(`${label}:${ctx.state.count}`); return ctx.lastComponent; }
    return new ctor(`${label}:${ctx.state.count}`);
  };

  class NativeComp extends FakeText {}
  class ModComp extends FakeText {}
  const dispatch = createRendererDispatch({
    toolName: 'bash',
    getPreset: () => preset,
    getRevision: () => revision,
    originalRenderCall: makeTracked('native-call', NativeComp),
    originalRenderResult: (_res, _opt, _theme, ctx) => {
      seenStates['native-result'] = ctx.state;
      seenLast.push({ label: 'native-result', reused: ctx.lastComponent !== undefined });
      return new NativeComp(`res:${ctx.state.owner}`);
    },
    getModRenderer: () => activeMod,
  });

  const rawState = Object.freeze({});
  const c1 = dispatch.renderCall({ command: 'echo 1' }, plainTheme, { state: rawState });
  const c2 = dispatch.renderCall({ command: 'echo 2' }, plainTheme, { state: rawState, lastComponent: c1 });
  assert.equal(c1, c2);
  assert.equal(seenLast[1].reused, true);

  // Switching slot call -> result must NOT pass call's lastComponent, but shares native WeakMap lane
  dispatch.renderResult({ content: [] }, {}, plainTheme, { state: rawState, lastComponent: c2 });
  assert.equal(seenLast[2].reused, false);
  assert.equal(seenStates['native-call'], seenStates['native-result']);
  assert.equal(seenStates['native-result'].owner, 'native-call');

  // Switching to mod gets isolated WeakMap state and rejects native's lastComponent
  activeMod = { id: 'custom-mod', renderCall: makeTracked('mod-call', ModComp) };
  const m1 = dispatch.renderCall({ command: 'echo 3' }, plainTheme, { state: rawState, lastComponent: c2 });
  assert.equal(seenLast[3].reused, false);
  assert.notEqual(seenStates['mod-call'], seenStates['native-call']);
  assert.equal(seenStates['mod-call'].owner, 'mod-call');
  assert.equal(seenStates['native-call'].owner, 'native-call');

  // Same slot + same mod + same revision reuses inner ModComp
  const m2 = dispatch.renderCall({ command: 'echo 4' }, plainTheme, { state: rawState, lastComponent: m1 });
  assert.equal(seenLast[4].reused, true);

  // Bumping revision invalidates lastComponent reuse
  revision = 2;
  dispatch.renderCall({ command: 'echo 5' }, plainTheme, { state: rawState, lastComponent: m2 });
  assert.equal(seenLast[5].reused, false);
});

test('throwing mod, non-Component return, and render-time throw quarantine per (mod,revision) with 1 warning and fall back cleanly', () => {
  let preset = 'compact';
  let revision = 1;
  let modCalls = 0;
  let activeMod = { id: 'bad-throw', renderCall: () => { modCalls += 1; throw new Error('call boom'); } };
  const errors = [];

  const dispatch = createRendererDispatch({
    toolName: 'read',
    getPreset: () => preset,
    getRevision: () => revision,
    getModRenderer: () => activeMod,
    onError: info => errors.push(info),
  });

  const c1 = dispatch.renderCall({ path: 'a.mjs' }, plainTheme, {});
  const c2 = dispatch.renderCall({ path: 'a.mjs' }, plainTheme, {});
  assert.match(c1.render(80)[0], /read a\.mjs/);
  assert.match(c2.render(80)[0], /read a\.mjs/);
  assert.equal(modCalls, 1);
  assert.equal(dispatch.isQuarantined('bad-throw', 1), true);
  assert.equal(errors.length, 1);

  // Non-Component return falls back with 1 warning
  activeMod = { id: 'bad-shape', renderCall: () => ({ notAComponent: true }) };
  const s1 = dispatch.renderCall({ path: 'b.mjs' }, plainTheme, {});
  dispatch.renderCall({ path: 'b.mjs' }, plainTheme, {});
  assert.match(s1.render(80)[0], /read b\.mjs/);
  assert.equal(dispatch.isQuarantined('bad-shape', 1), true);
  assert.equal(errors.filter(e => e.modId === 'bad-shape').length, 1);

  // Render-time throw inside returned Component quarantines with 1 warning and falls back to preset
  activeMod = { id: 'bad-render', renderCall: () => ({ render() { throw new Error('render boom'); }, invalidate() {} }) };
  const rComp = dispatch.renderCall({ path: 'c.mjs' }, plainTheme, {});
  assert.deepEqual(rComp.render(80), ['read c.mjs']);
  assert.deepEqual(rComp.render(80), ['read c.mjs']);
  assert.equal(dispatch.isQuarantined('bad-render', 1), true);
  assert.equal(errors.filter(e => e.modId === 'bad-render').length, 1);

  // Revision bump clears quarantine for the new revision
  revision = 2;
  activeMod = { id: 'bad-throw', renderCall: () => new FakeText('recovered-v2') };
  assert.equal(dispatch.isQuarantined('bad-throw', 2), false);
  assert.deepEqual(dispatch.renderCall({ path: 'd.mjs' }, plainTheme, {}).render(80), ['recovered-v2']);
});

test('entry and message dispatchers follow mod -> preset -> native -> sanitized fallback and redact private fields', () => {
  let preset = 'standard';
  let entryMod = null;
  const entryErrors = [];
  const entryDispatch = createEntryRendererDispatch({
    customType: 'tui-modes:status',
    getPreset: () => preset,
    getRevision: () => 1,
    originalRender: () => { throw new Error('native entry crash'); },
    getModRenderer: () => entryMod,
    onError: info => entryErrors.push(info),
  });

  // Native throws -> 1 warning + sanitized fallback with redacted secret
  const e1 = entryDispatch.render({ data: { mode: 'standard', token: 'secret123456' } }, { expanded: false, outputPad: 1 }, plainTheme, {});
  assert.equal(entryErrors.length, 1);
  const e1Text = e1.render(80).join('\n');
  assert.match(e1Text, /\[tui-modes:status\]/);
  assert.equal(e1Text.includes('secret123456'), false);

  preset = 'minimal';
  const eMin = entryDispatch.render({ data: { mode: 'standard' } }, { expanded: false }, plainTheme, {}).render(80).join('\n');
  assert.equal(eMin, '[tui-modes:status]');

  entryMod = { id: 'card-mod', render: () => new FakeText('mod-entry') };
  assert.deepEqual(entryDispatch.render({ data: {} }, {}, plainTheme, {}).render(80), ['mod-entry']);

  const msgDispatch = createMessageRendererDispatch({
    customType: 'tui-modes:notice',
    getPreset: () => 'verbose',
    getRevision: () => 1,
  });
  const mText = msgDispatch.render({ content: 'hello\x1b[31m world', details: { api_key: 'sk-1234567890abcdef1234', ok: true } }, { expanded: true }, plainTheme, {}).render(80).join('\n');
  assert.match(mText, /hello world/);
  assert.match(mText, /ok=true/);
  assert.equal(mText.includes('sk-1234567890abcdef1234'), false);
});
