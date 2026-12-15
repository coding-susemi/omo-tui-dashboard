import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerBuiltinRenderers, ToolOverrideRevokedError } from '../src/renderer-registration.mjs';

const repaint = bash => bash.renderResult({ content: [] }, { isPartial: true }, {}, { state: {} });

for (const canUnregister of [true, false]) {
  for (const failure of ['register', 'factory']) {
    test(`${failure} failure retires retained tools and native intervals across retry ${canUnregister ? 'with' : 'without'} unregisterTool`, async t => {
      const rejection = new Error('edit rejected');
      const timers = [];
      t.after(() => timers.forEach(clearInterval));
      const retained = [];
      const catalog = new Map();
      let failing = true;
      const execute = t.mock.fn(async () => 'stub');
      const liveTimers = () => timers.filter(timer => !timer._destroyed).length;
      const duringRemoval = [];
      const pi = {
        engine: {
          createReadToolDefinition: () => ({ execute }),
          createBashToolDefinition: () => ({
            execute,
            renderResult(_result, _options, _theme, ctx) {
              ctx.state.interval = setInterval(() => {}, 1000);
              timers.push(ctx.state.interval);
              return { render: () => [], invalidate() {} };
            },
          }),
          createEditToolDefinition() {
            if (failing && failure === 'factory') throw rejection;
            return { execute };
          },
        },
        registerTool(def) {
          if (failing) {
            retained.push(def);
            if (def.name === 'bash') repaint(def);
            if (def.name === 'edit') throw rejection;
          }
          catalog.set(def.name, def);
        },
        unregisterTool: canUnregister ? name => {
          duringRemoval.push(liveTimers());
          catalog.delete(name);
        } : undefined,
      };
      const mount = () => registerBuiltinRenderers({
        pi, env: {}, builtinToolRenderers: 'standard', getPreset: () => 'off',
      });

      assert.throws(mount, error => error === rejection);
      assert.equal(timers.length, 1);
      assert.equal(liveTimers(), 0);
      assert.deepEqual(duringRemoval, canUnregister ? [0, 0] : []);
      assert.deepEqual([...catalog.keys()], canUnregister ? [] : ['read', 'bash']);
      for (const def of retained) await assert.rejects(def.execute(), ToolOverrideRevokedError);
      const staleBash = retained.find(def => def.name === 'bash');
      repaint(staleBash);
      assert.equal(liveTimers(), 0);

      failing = false;
      const retry = mount();
      t.after(() => retry.dispose());
      assert.deepEqual([...catalog.keys()], ['read', 'bash', 'edit']);
      for (const def of retained) await assert.rejects(def.execute(), ToolOverrideRevokedError);
      assert.equal(execute.mock.callCount(), 0);
      repaint(staleBash);
      assert.equal(liveTimers(), 0);
      const activeRead = catalog.get('read');
      await activeRead.execute();
      assert.equal(execute.mock.callCount(), 1);
      repaint(catalog.get('bash'));
      assert.equal(liveTimers(), 1);
      retry.dispose();
      assert.equal(liveTimers(), 0);
      await assert.rejects(activeRead.execute(), ToolOverrideRevokedError);
    });
  }
}
