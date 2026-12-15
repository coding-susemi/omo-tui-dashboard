import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { Worker } from 'node:worker_threads';

// One additional native module per disposable revision, not per host. Only
// parsing needs the VM flag. Mod code and its imports stay in the host realm.
export async function compileActivation(revision) {
  const worker = new Worker(new URL('./mod-declarations.mjs', import.meta.url), {
    // Keep the runtime's VM experimental notice off the fullscreen terminal.
    stderr: true, execArgv: ['--experimental-vm-modules'], workerData: { modSource: revision.source },
  });
  let source;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 5000);
  try {
    [source] = await once(worker, 'message', { signal: controller.signal });
  } finally {
    clearTimeout(deadline);
    await worker.terminate();
  }

  const href = `${revision.href}.activate`;
  const hook = registerHooks({
    load(url, context, next) {
      return url === href ? { format: 'module', source, shortCircuit: true } : next(url, context);
    },
  });
  try {
    return (await import(href)).default;
  } finally {
    hook.deregister();
  }
}
