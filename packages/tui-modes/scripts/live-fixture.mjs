import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const session = 'session-20261214-ko';
const timestamp = '2026-12-14T12:00:00.000Z';
const repository = resolve(import.meta.dirname, '../../..');

function json(path, object) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(object) + '\n');
}

function seedSession(cwd, path, id, populate = legacyHistory) {
  const records = [{ type: 'session', version: 3, cwd, id, timestamp }];
  function add(entry) {
    const index = records.length;
    records.push({ ...entry, id: index.toString(16).padStart(8, '0'),
      parentId: index === 1 ? null : records.at(-1).id, timestamp });
  }
  populate(add, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return path;
}

function legacyHistory(add, id) {
  for (let i = 0; i < 55; i++) {
    add({ type: 'message', message: { role: 'user', timestamp: Date.parse(timestamp) + i,
      content: `Transcript ${i} : ${id === session ? 'history' : id}` } });
  }
  const tasks = [id === session ? '현재 작업 🚀' : `작업 ${id}`, '한글 작업 필터', '완료 확인'].map((content, i) =>
    ({ content, status: ['in_progress', 'pending', 'completed'][i] }));
  add({ type: 'custom', customType: 'senpi.todo-state', data: { phases: [{ name: '검증 단계', tasks }] } });
  add({ type: 'custom', customType: 'tui-modes:status', data: { title: 'RenderQA', detail: 'EXPANDED_QA' } });
}

function splitHistory(add) {
  const turns = [
    ['검색창에서 서울  숲을 치면 결과가 사라져. 공백이랑 한글 입력을 같이 봐줘.',
      '같은 검색어를 띄어쓰기만 바꿔 비교할게요. 입력 중에 나간 요청도 따로 보겠습니다.'],
    ['색인을 다시 만들어야 할까?',
      '아니요. `src/search/query.ts`에서 빈 단어가 필터에 남습니다.\n\n' +
      '```\n입력            결과 수    첫 번째 장소\n"서울 숲"        18건      서울숲 공원\n"서울  숲"        0건      없음\n"  서울 숲"       0건      없음\n```'],
    ['요청 직전에 공백을 정리하고 결과 순위도 확인해 줘.',
      '양끝 공백을 제거하고 연속 공백을 한 번만 나눴습니다.\n\n' +
      '```ts\nconst terms = input.trim().split(/\\s+/);\n```\n\n공백 사례 12건이 통과했고 첫 번째 결과는 모두 서울숲 공원입니다.'],
    ['한글을 다 치기 전에 예전 결과가 잠깐 보이는 것도 같은 문제야?',
      '그건 별개예요. ‘숲’이 완성되기 전에 보낸 요청이 더 늦게 도착합니다.\n\n' +
      '```\n15:41:12.018   입력 중     서울 수    요청 41\n15:41:12.093   입력 완료   서울 숲    요청 42\n15:41:12.310   늦은 응답   요청 41    목록 덮어씀\n```\n\n' +
      '조합 중에는 요청을 멈추고 오래된 응답은 버리도록 두 경로를 나눠 보고 있어요.'],
  ];
  let time = Date.parse(timestamp);
  for (const [question, answer] of turns) {
    add({ type: 'message', message: { role: 'user', timestamp: time++, content: question } });
    add({ type: 'message', message: { role: 'assistant', timestamp: time++,
      api: 'openai-responses', provider: 'openai', model: 'gpt-5', stopReason: 'stop',
      usage: { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 280,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'text', text: answer }] } });
  }
  const phase = (name, done, items, active = false) => ({ name, tasks: items.map((content, i) =>
    ({ content, status: i < done ? 'completed' : active && i === done ? 'in_progress' : 'pending' })) });
  add({ type: 'custom', customType: 'senpi.todo-state', data: { phases: [
    phase('재현', 4, ['실패 사례 추출', '공백 변형 12종 준비', '모바일 입력 확인', '기존 순위 저장']),
    phase('검색어 정규화', 2, ['입력 양끝의 공백 제거', '연속 공백을 한 칸으로 통일', '한글 조합 중 검색 호출 막기',
      '완성된 검색어로 한 번만 요청', '띄어쓰기별 결과 순위 비교', '검색 기록 중복 확인',
      '빈 검색어에서 목록 초기화', '이전 응답이 덮어쓰지 않게 확인'], true),
    phase('검증', 0, ['단위 테스트 실행', '모바일 회귀 확인', '응답 시간 비교', '변경 내역 정리', '검토 요청']),
  ] } });
}

function splitSources(agent, state, session) {
  const now = Date.now();
  const ago = seconds => new Date(now - seconds * 1000).toISOString();
  for (const [key, description, category, age, rate, parent, ended] of [
    ['mobile', '모바일 입력 순서', 'mobile', 102, 67],
    ['slow', '느린 응답 비교', 'integration', 73, 52],
    ['trace', '조합 종료 이벤트 추적', 'explore', 28, 71, 'mobile'],
    ['replay', '응답 역순 재생', 'quick', 16, 60, 'slow'],
    ['cases', '실패 사례 수집', 'explore', 538, 54, null, 490],
    ['index', '색인 규칙 확인', 'deep', 406, 58, null, 350],
    ['base', '기준 순위 저장', 'explore', 311, 68, null, 280],
    ['ime', '종료 감지', 'deep', 84, 49],
    ['rank', '순위 비교', 'explore', 51, 62],
  ]) {
    const task_id = `st_search_${key}`;
    json(join(state, `tasks/${task_id}.json`), { task_id, description, category,
      agent: key === 'mobile' ? 'explore' : key === 'slow' ? 'deep' : undefined,
      parent_session_id: parent ? `child-${parent}` : session, child_session_id: `child-${key}`,
      model: category === 'mobile' ? 'claude-sonnet-4-5' : 'gpt-5.1-codex', reasoning_effort: 'high',
      status: ended ? 'completed' : 'running', created_at: ago(age), updated_at: ago(ended ?? 0),
      run_stats: { tokens_per_second: rate, turns: 4, tool_calls: 9 } });
  }
  const nodes = [
    ['raw', '입력 분류', 'completed'], ['space', '공백 정리', 'completed'],
    ['ime', '조합', 'running'], ['rank', '순위 비교', 'running'], ['empty', '빈 검색어 · 준비', 'pending'],
    ['send', '요청 횟수', 'blocked'], ['order', '응답 순서', 'blocked'], ['merge', '결과 검토', 'blocked'],
  ].map(([id, label, state]) => ({ id, label, state, taskId: state === 'running' ? `st_search_${id}` : undefined }));
  const edges = [['raw', 'space'], ['space', 'ime'], ['space', 'rank'], ['space', 'empty'],
    ['ime', 'send'], ['rank', 'order'], ['send', 'merge'], ['order', 'merge'], ['empty', 'merge']]
    .map(([from, to]) => ({ from, to }));
  json(join(state, 'dag/runs/search.json'), { schemaVersion: 1, parentSessionId: session,
    runId: 'search', name: 'Q1', status: 'running', createdAt: ago(200), updatedAt: ago(0), nodes, edges });
  for (const [seconds, from, to, summary, kind = 'notify', reply] of [
    [540, '리드', '분석', '공백 변형 확인'], [510, '검색', '리드', '기존 순위 저장'],
    [490, '분석', '리드', '예시 12건 전달'], [280, '검색', '검증', '비교 기준 전달'],
    [195, '검증', '리드', '공백 사례 통과'], [130, '리드', 'Advisor', '조합 중에도 요청할까요?', 'ask'],
    [122, 'Advisor', '리드', '조합이 끝나면 한 번만요.', 'ask', 130],
    [35, '모바일', '리드', '한글 입력 재현 완료'], [31, '리드', '검색', '어느 응답이 늦었죠?', 'ask'],
    [23, '검색', '리드', '41번이 뒤늦게 왔어요.', 'ask', 31], [21, '검색', '검증', '응답 로그 전달'],
    [16, '리드', '검증', '역순 응답도 막히나요?', 'ask'], [7, '리드', '모바일', '조합 후 한 번만 나가나요?', 'ask'],
  ]) {
    appendFileSync(join(agent, 'coordination-activity.jsonl'), JSON.stringify({ v: 1, session,
      id: String(reply ?? seconds), ts: ago(seconds), kind, from, to, summary, ok: kind === 'ask' && !reply ? null : true,
      ...(reply ? { phase: 'reply', latency_ms: 8000 } : {}) }) + '\n');
  }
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
  // Transcript exit discards the fullscreen renderer before session_shutdown.
  // Keep it mounted here so even the final quit must restore the exact root.
  json(join(agent, 'settings.json'), { quietStartup: true, fullscreenScrollbar: 'always', fullscreenExitOutput: 'resume-hint',
    fullscreenWheelScrollLines: 1,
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
  splitSources(agent, state, 'search-ko');
  return { root, cwd, env, agent, split: seedSession(cwd, join(root, 'split.jsonl'), 'search-ko', splitHistory),
    main: seedSession(cwd, join(root, 'fixture.jsonl'), session),
    child: seedSession(cwd, join(state, 'children/child.jsonl'), 'child') };
}
