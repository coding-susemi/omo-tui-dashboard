import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEntryRendererDispatch,
  createRendererDispatch,
  sanitizeRenderText,
  visibleWidth,
} from '../src/renderers.mjs';

const plainTheme = Object.freeze({ fg: (_token, text) => text, bold: text => text });

test('redacts quoted JSON private values and repeated-char base64 payloads even on wide widths', () => {
  const repeatedB64 = Buffer.alloc(96).toString('base64');
  const ffB64 = Buffer.alloc(96, 0xff).toString('base64');
  const jsonPayload = JSON.stringify({
    password: 'SYNTHETIC-PASSWORD',
    api_key: 'SYNTHETIC-KEY',
    token: 'SYNTHETIC-TOK',
    safe: 'visible-value',
  });

  const cleanedJson = sanitizeRenderText(jsonPayload);
  assert.equal(cleanedJson.includes('SYNTHETIC-PASSWORD'), false);
  assert.equal(cleanedJson.includes('SYNTHETIC-KEY'), false);
  assert.equal(cleanedJson.includes('SYNTHETIC-TOK'), false);
  assert.match(cleanedJson, /visible-value/);

  const dispatch = createRendererDispatch({ toolName: 'read', getPreset: () => 'verbose' });
  const jsonLines = dispatch.renderResult({ content: [{ type: 'text', text: jsonPayload }] }, { expanded: true }, plainTheme, {}).render(200);
  assert.equal(jsonLines.join('\n').includes('SYNTHETIC-PASSWORD'), false);
  assert.match(jsonLines.join('\n'), /"password":"\[redacted\]"/);

  for (const blob of [repeatedB64, ffB64]) {
    const out = dispatch.renderResult({ content: [{ type: 'text', text: blob }] }, { expanded: true }, plainTheme, {}).render(200);
    assert.equal(out.join('\n').includes(blob), false);
    assert.match(out.join('\n'), /\[base64 redacted\]/);
  }
});

test('malformed read offset and limit strip CSI escape sequences before formatting', () => {
  const dispatch = createRendererDispatch({ toolName: 'read', getPreset: () => 'verbose' });
  const call1 = dispatch.renderCall({ path: '한글', offset: '\x1b[31m1' }, plainTheme, {}).render(80);
  assert.deepEqual(call1, ['read 한글:1']);
  assert.equal(call1[0].includes('\x1b'), false);

  const call2 = dispatch.renderCall({ path: '한글', offset: '\x1b[31m2', limit: '\x1b[32m5' }, plainTheme, {}).render(80);
  assert.deepEqual(call2, ['read 한글:2-6']);
  assert.equal(call2[0].includes('\x1b'), false);

  const call3 = dispatch.renderCall({ path: '한글', offset: '\x1b[31mbad' }, plainTheme, {}).render(80);
  assert.deepEqual(call3, ['read 한글:bad']);
  assert.equal(call3[0].includes('\x1b'), false);
});

test('full CJK and East Asian Wide code points including U+1B000 measure width 2 and wrap within 2 columns', () => {
  for (const glyph of ['𛀀', '𠀀', '한', '東', 'Ａ']) {
    assert.equal(visibleWidth(glyph), 2, glyph);
  }
  const dispatch = createRendererDispatch({ toolName: 'read', getPreset: () => 'verbose' });
  const lines = dispatch.renderResult({ content: [{ type: 'text', text: '𛀀𛀀' }] }, {}, plainTheme, {}).render(2);
  for (const line of lines) assert.ok(visibleWidth(line) <= 2, `overflow width=${visibleWidth(line)}: ${line}`);
  assert.equal(lines.filter(line => line === '𛀀').length, 2);
});

test('lastComponent reuse requires callback identity match even at the same mod id, slot, and revision', () => {
  const comp = label => ({ render: () => [label], invalidate() {} });
  let mod = { id: 'same-id', renderCall: () => comp('A') };
  const dispatch = createRendererDispatch({
    toolName: 'read',
    getPreset: () => 'off',
    getRevision: () => 1,
    getModRenderer: () => mod,
  });

  const first = dispatch.renderCall({ path: 'a.mjs' }, plainTheme, {});
  assert.deepEqual(first.render(80), ['A']);

  // Same id, same slot, same revision, DIFFERENT callback -> must NOT receive previous component
  const callbackB = (_args, _theme, ctx) => ctx.lastComponent ?? comp('B');
  mod = { id: 'same-id', renderCall: callbackB };
  const second = dispatch.renderCall({ path: 'a.mjs' }, plainTheme, { lastComponent: first });
  assert.deepEqual(second.render(80), ['B']);

  // Same callbackB again -> DOES reuse component
  let reused = false;
  mod = {
    id: 'same-id',
    renderCall: callbackB,
  };
  const third = dispatch.renderCall({ path: 'a.mjs' }, plainTheme, { lastComponent: second });
  reused = third.render(80)[0] === 'B';
  assert.equal(reused, true);
});

test('render-time throw falls back through preset and native while preserving isPartial, isError, and preset', () => {
  let preset = 'compact';
  const throwingMod = { id: 'late', renderResult: () => ({ render() { throw new Error('late render'); }, invalidate() {} }) };
  const dispatch = createRendererDispatch({
    toolName: 'read',
    getPreset: () => preset,
    getRevision: () => 1,
    getModRenderer: () => throwingMod,
    originalRenderResult: (_res, opts) => ({ render: () => [`native:${opts.isPartial}:${opts.isError}`], invalidate() {} }),
  });

  const partialLines = dispatch.renderResult({ content: [] }, { isPartial: true }, plainTheme, {}).render(80);
  assert.deepEqual(partialLines, ['Reading...']);
  assert.equal(dispatch.getWarnings().length, 1);

  // Already quarantined mod skips straight to preset on error too, preserving isError
  const errorLines = dispatch.renderResult({ content: [{ type: 'text', text: 'disk full' }], isError: true }, { expanded: false }, plainTheme, {}).render(80);
  assert.deepEqual(errorLines, ['disk full']);
  assert.equal(dispatch.getWarnings().length, 1);

  // With preset='off', render-time throw falls back to native preserving isPartial/isError
  preset = 'off';
  const nativeFallbackDispatch = createRendererDispatch({
    toolName: 'read',
    getPreset: () => preset,
    getRevision: () => 1,
    getModRenderer: () => throwingMod,
    originalRenderResult: (_res, opts) => ({ render: () => [`native:${opts.isPartial}:${opts.isError}`], invalidate() {} }),
  });
  assert.deepEqual(nativeFallbackDispatch.renderResult({ content: [] }, { isPartial: true }, plainTheme, {}).render(80), ['native:true:false']);
  assert.equal(nativeFallbackDispatch.getWarnings().length, 1);

  // Entry dispatch render-time throw also preserves preset tier
  const entryDispatch = createEntryRendererDispatch({
    customType: 'tui-modes:status',
    getPreset: () => 'minimal',
    getRevision: () => 1,
    getModRenderer: () => ({ id: 'bad-entry', render: () => ({ render() { throw new Error('entry render'); }, invalidate() {} }) }),
  });
  assert.deepEqual(entryDispatch.render({ data: { detail: 'hidden-in-minimal' } }, { expanded: false }, plainTheme, {}).render(80), ['[tui-modes:status]']);
});

test('quarantined mod proxy blocks repeated invalidate calls and subsequent renders with one warning', () => {
  let invalidateHits = 0;
  let renderHits = 0;
  const dispatch = createRendererDispatch({
    toolName: 'read',
    getPreset: () => 'compact',
    getRevision: () => 1,
    getModRenderer: () => ({
      id: 'bad-inv',
      renderCall: () => ({
        render() { renderHits += 1; return ['mod-line']; },
        invalidate() { invalidateHits += 1; throw new Error('invalidate boom'); },
      }),
    }),
  });

  const comp = dispatch.renderCall({ path: 'z.mjs' }, plainTheme, {});
  comp.invalidate();
  comp.invalidate();
  assert.equal(invalidateHits, 1);
  assert.equal(dispatch.isQuarantined('bad-inv', 1), true);
  assert.equal(dispatch.getWarnings().length, 1);

  // Subsequent render on same proxy must fall back without invoking raw render()
  assert.deepEqual(comp.render(80), ['read z.mjs']);
  assert.equal(renderHits, 0);
  assert.equal(dispatch.getWarnings().length, 1);
});
