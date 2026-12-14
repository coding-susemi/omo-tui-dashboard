import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function resolveStateDir({ env = process.env, agentDir } = {}) {
  const override = env?.OMO_TUI_MODES_STATE_DIR;
  if (typeof override === 'string' && override.trim() !== '') return resolve(override.trim());
  const fromEnv = [env?.SENPI_CODING_AGENT_DIR, env?.OMO_CODING_AGENT_DIR, env?.PI_CODING_AGENT_DIR]
    .find(value => typeof value === 'string' && value.trim() !== '');
  const explicitAgent = typeof agentDir === 'string' && agentDir.trim() !== '' ? agentDir.trim() : undefined;
  const base = explicitAgent ?? fromEnv ?? join(homedir(), '.omo', 'agent');
  return join(resolve(base), 'herdr-dashboard', 'state', 'tui-modes');
}

export function sessionStatePath(stateDir, sessionId = 'default') {
  const key = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : 'default';
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return join(stateDir, `tui-modes-session-${hash}.json`);
}

export function createSessionStateStore({ stateDir, sessionId = 'default', fs = {} } = {}) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') throw new TypeError('stateDir is required');
  const read = fs.readFile ?? readFile;
  const write = fs.writeFile ?? writeFile;
  const makeDir = fs.mkdir ?? mkdir;
  const move = fs.rename ?? rename;
  const remove = fs.rm ?? rm;
  const path = sessionStatePath(stateDir, sessionId);
  return {
    path,
    sessionId,
    async load() {
      let text;
      try { text = await read(path, 'utf8'); }
      catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
      try { return JSON.parse(String(text).replace(/^\uFEFF/, '')); }
      catch (error) { if (error instanceof SyntaxError) return null; throw error; }
    },
    async save(state) {
      await makeDir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await write(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
        await move(temporary, path);
      } finally {
        await remove(temporary, { force: true });
      }
    },
  };
}
