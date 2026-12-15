import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const session = 'session-20261214-ko';
const timestamp = '2026-12-14T12:00:00.000Z';
const repository = resolve(import.meta.dirname, '../../..');

function json(path, object) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(object) + '\n');
}

function seedSession(cwd, path, id) {
  const records = [{ type: 'session', version: 3, cwd, id, timestamp }];
  function add(entry) {
    const index = records.length;
    records.push({ ...entry, id: index.toString(16).padStart(8, '0'),
      parentId: index === 1 ? null : records.at(-1).id, timestamp });
  }
  for (let i = 0; i < 55; i++) {
    add({ type: 'message', message: { role: 'user', timestamp: Date.parse(timestamp) + i,
      content: `Transcript ${i} : ${id === session ? 'history' : id}` } });
  }
  const tasks = [id === session ? '현재 작업 🚀' : `작업 ${id}`, '한글 작업 필터', '완료 확인'].map((content, i) =>
    ({ content, status: ['in_progress', 'pending', 'completed'][i] }));
  add({ type: 'custom', customType: 'senpi.todo-state', data: { phases: [{ name: '검증 단계', tasks }] } });
  add({ type: 'custom', customType: 'tui-modes:status', data: { title: 'RenderQA', detail: 'EXPANDED_QA' } });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return path;
}

export function installFixture(root, commands) {
  const agent = join(root, 'agent'), cwd = join(root, 'work'), state = join(cwd, '.omo', 'senpi-task');
  mkdirSync(cwd);
  // Native launchers may merge env. Remove inherited credentials, pane and
  // child routing variables from this standalone QA process before spawning.
  for (const key of Object.keys(process.env)) {
    if (!/^(SystemRoot|windir|ComSpec|PATHEXT|SystemDrive|PROCESSOR_ARCHITECTURE|GIT_MASTER)$/i.test(key)) {
      delete process.env[key];
    }
  }
  const system = join(process.env.SystemRoot, 'System32');
  const env = Object.assign(process.env, {
    PATH: [dirname(process.execPath), system, join(system, 'WindowsPowerShell/v1.0')].join(';'),
    HOME: root, USERPROFILE: root, HOMEDRIVE: root.slice(0, 2), HOMEPATH: root.slice(2),
    APPDATA: join(root, 'app'), LOCALAPPDATA: join(root, 'local'), TMPDIR: root, TMP: root, TEMP: root,
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
    SENPI_CODING_AGENT_DIR: agent, OMO_CODING_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent,
    QA_ROOT: root, PI_OFFLINE: '1', SENPI_OFFLINE: '1', OMO_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    TERM: 'xterm-256color', COLORTERM: 'truecolor', SENPI_RUNTIME: 'node',
  });
  for (const args of [['scripts/build.mjs'], ['bin/omo-herdr-dashboard.mjs', 'install', '--agent-dir', agent, '--lang', 'ko']]) {
    commands.push({ cwd: repository, args, stdout: execFileSync(process.execPath, args,
      { cwd: repository, env, timeout: 60000, encoding: 'utf8' }) });
  }
  // The snapshot launcher tries to acquire <agent>/runtime/.lock before
  // claiming its install. A non-directory makes it take its run-here path
  // without writing a claim or updating the owner's runtime marker.
  writeFileSync(join(agent, 'runtime'), '', { flag: 'wx' });
  json(join(agent, 'settings.json'), { quietStartup: true, fullscreenScrollbar: 'always',
    enableInstallTelemetry: false, defaultProjectTrust: 'never', theme: 'dark' });
  json(join(agent, 'tui-modes.json'), { version: 1, trustedMods: ['broken'], enabledMods: ['broken'] });
  mkdirSync(join(agent, 'tui-mods'));
  writeFileSync(join(agent, 'tui-mods/broken.mjs'),
    `export default { id:'broken', apiVersion:1, slots:{ status(){ throw new Error('QA_THROW') } } };`);
  writeFileSync(join(agent, 'tui-mods/untrusted.mjs'),
    `import {writeFileSync} from 'node:fs'; writeFileSync(process.env.QA_ROOT+'/unexpected','loaded');`);
  // Only the probe is auto-discovered. It invokes the installed default
  // factory once and observes the actual returned lifecycle counters.
  const extensions = join(agent, 'extensions');
  mkdirSync(join(agent, 'probe'));
  renameSync(join(extensions, 'omo-herdr-dashboard.js'), join(agent, 'probe/omo-herdr-dashboard.js'));
  copyFileSync(new URL('live-probe.mjs', import.meta.url), join(agent, 'probe/index.mjs'));
  copyFileSync(new URL('live-resources.mjs', import.meta.url), join(agent, 'probe/live-resources.mjs'));
  writeFileSync(join(extensions, 'qa.js'), `export { default } from '../probe/index.mjs';\n`);
  json(join(state, 'tasks/st_worker_01.json'), { task_id: 'st_worker_01', parent_session_id: session,
    description: '작업자 검토', status: 'running', created_at: timestamp, updated_at: timestamp });
  json(join(state, 'dag/runs/qa.json'), { schemaVersion: 1, parentSessionId: session,
    runId: 'qa', name: '검증 그래프', status: 'running', createdAt: timestamp, updatedAt: timestamp,
    nodes: [{ id: 'a', state: 'running', label: '빌드 단계' }], edges: [] });
  json(join(agent, 'coordination-activity.jsonl'), { v: 1, id: 'qa', ts: timestamp, kind: 'notify',
    session, from: 'worker', to: 'lead', summary: '협업 메시지', ok: true });
  seedSession(cwd, join(root, 'second.jsonl'), 'second');
  return { root, cwd, env, agent, main: seedSession(cwd, join(root, 'fixture.jsonl'), session),
    child: seedSession(cwd, join(state, 'children/child.jsonl'), 'child') };
}
