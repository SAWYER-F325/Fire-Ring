// 主会话停了、派出去的子 agent 还在跑：算在跑；跑完 Claude 接着说完，才响一次「完成」。
// （2026-12-28 用户：主会话没有新变动，但子 agent 还在后台跑，要认得出来。）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-agents-'));
useHome(home);
Object.assign(process.env, { CODEX_HOME: path.join(home, '.codex'), FIRE_RING_DATA_DIR: path.join(home, 'data') });
const project = path.join(home, '.claude', 'projects', 'p');
const codexDay = path.join(home, '.codex', 'sessions', '2026', '01', '01');
for (const dir of [project, codexDay]) fs.mkdirSync(dir, { recursive: true });
const { readClaudeSessions, readCodexSessions } = await import('../src/providers.mjs');
const { createTracker, statusOf } = await import('../src/status.mjs');
const { createAlerts } = await import('../src/alerts.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const MINUTE = 60_000;
const touch = (file, ago) => fs.utimesSync(file, (Date.now() - ago) / 1000, (Date.now() - ago) / 1000);
const put = (file, lines, ago = 0) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, lines.map((l) => JSON.stringify(l) + '\n').join('')); touch(file, ago); };
const row = (id, type, content, ago, extra = {}) => ({ type, sessionId: id, cwd: '/x', timestamp: new Date(Date.now() - ago).toISOString(), message: { role: type, content, ...extra } });
const says = (id, text, ago = 0) => row(id, 'user', text, ago);
const uses = (id, name, input, ago) => row(id, 'assistant', [{ type: 'tool_use', id: name + '1', name, input }], ago, { stop_reason: 'tool_use' });
const gets = (id, name, text, ago) => row(id, 'user', [{ type: 'tool_result', tool_use_id: name + '1', content: [{ type: 'text', text }] }], ago);
const ends = (id, ago = 0) => row(id, 'assistant', [{ type: 'text', text: '好了' }], ago, { stop_reason: 'end_turn', id: 'end' + Math.random() });
const main = (id) => path.join(project, id + '.jsonl');
const agentLog = (id, agent) => path.join(project, id, 'subagents', 'agent-' + agent + '.jsonl');
const LAUNCHED = (agent) => `Async agent launched successfully. (internal)\nagentId: ${agent} (internal ID)`;
const note = (agent) => `<task-notification>\n<task-id>${agent}</task-id>\n<status>completed</status>\n</task-notification>`;
const claude = (id) => readClaudeSessions().find((s) => s.id === id);
/** 派一个子 agent 出去，主会话 `ago` 前就说完了；子 agent 最后一次写记录在 `wrote` 前。 */
function sent(id, { ago, wrote, input = { description: 'x' } }) {
  put(main(id), [says(id, '做', ago), uses(id, 'Agent', input, ago), gets(id, 'Agent', LAUNCHED('a' + id), ago), ends(id, ago)], ago);
  put(agentLog(id, 'a' + id), [{ type: 'user' }], wrote);
}

test('子 agent 还在写它的记录，主会话就算在跑，不管主会话停了多久', () => {
  sent('new', { ago: 1000, wrote: 1000 });
  sent('long', { ago: 180 * MINUTE, wrote: 5 * MINUTE });
  sent('busy', { ago: 60 * MINUTE, wrote: 22 * MINUTE });            // 正在跑一条很长的命令
  sent('silent', { ago: 60 * MINUTE, wrote: 45 * MINUTE });          // 碰到额度，或者 App 关了
  const flow = path.join(project, 'flow', 'subagents', 'workflows', 'wf_1');
  put(main('flow'), [says('flow', '做', 90 * MINUTE), uses('flow', 'Workflow', {}, 90 * MINUTE),
    gets('flow', 'Workflow', `Workflow launched in background. Task ID: w1\nSummary: x\nTranscript dir: ${flow}\nScript file: /x`, 90 * MINUTE), ends('flow', 90 * MINUTE)], 90 * MINUTE);
  put(path.join(flow, 'agent-1.jsonl'), [{}], 80 * MINUTE);
  put(path.join(flow, 'agent-2.jsonl'), [{}], MINUTE);
  assert.deepEqual(['new', 'long', 'busy', 'silent', 'flow'].map((id) => claude(id).running), [true, true, true, false, true]);
  assert.equal(claude('silent').quietEnd, true, '没跑完就停了，不当成完成');
});

test('主会话还开着、一直在等子 agent 交活：超过 20 分钟没动静也算在跑', () => {
  put(main('inside'), [says('inside', '做', 50 * MINUTE), uses('inside', 'Agent', {}, 50 * MINUTE)], 50 * MINUTE);
  assert.equal(claude('inside').running, false);
  put(agentLog('inside', 'z'), [{}], MINUTE);
  put(main('inside2'), [says('inside2', '做', 50 * MINUTE), uses('inside2', 'Agent', {}, 50 * MINUTE)], 50 * MINUTE);
  put(agentLog('inside2', 'z'), [{}], MINUTE);
  assert.equal(claude('inside2').running, true);
});

test('又给它派了活，接着算在跑；别处引用这几句话不算', () => {
  sent('again', { ago: 1000, wrote: 1000 });
  fs.appendFileSync(main('again'), [says('again', note('aagain')), ends('again')].map((l) => JSON.stringify(l) + '\n').join(''));
  assert.equal(claude('again').running, false);
  fs.appendFileSync(main('again'), [says('again', '再改改'), uses('again', 'SendMessage', { to: 'aagain' }, 0),
    gets('again', 'SendMessage', '{"success":true,"message":"Resuming agent aagain","resumedAgentId":"aagain"}', 0), ends('again')].map((l) => JSON.stringify(l) + '\n').join(''));
  assert.equal(claude('again').running, true);
  put(main('quote'), [says('quote', '看记录'), uses('quote', 'Bash', { command: 'cat x' }, 0), gets('quote', 'Bash', LAUNCHED('q'), 0), ends('quote')]);
  assert.equal(claude('quote').running, false);
});

/** 每次「看一眼」都走一遍真实的判断和提醒，返回响过的。 */
function watch(id) {
  const tracker = createTracker();
  const alerts = createAlerts({ config: () => ({ alerts: { sounds: { wait: 'a', done: 'b' }, notify: { wait: true, done: true, title: true }, volume: 60, tools: {}, remind: 0, pausedUntil: 0 }, providers: {} }) });
  const look = () => {
    const list = readClaudeSessions().filter((s) => s.id === id);
    tracker.update(list);
    for (const s of list) Object.assign(s, { turnEndedAt: tracker.endedAt(s.id), status: statusOf({ ...s, stopped: false, finished: tracker.finishedAt(s.id) !== null }) });
    alerts.observe(list);
    return list[0]?.status;
  };
  return { look, rang: () => alerts.latest().events.map((e) => e.kind) };
}

test('从派出去到跑完，只响一次「完成」；通知和接话之间正好看了一眼也不多响', () => {
  const id = 'whole';
  put(main(id), [says(id, '做')]);
  const { look, rang } = watch(id);
  assert.equal(look(), 'running');
  const more = (...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  more(uses(id, 'Agent', { run_in_background: 'true' }, 0), gets(id, 'Agent', LAUNCHED('w'), 0), ends(id));
  assert.equal(look(), 'running', '主会话停了，子 agent 还在跑');
  assert.deepEqual(rang(), []);
  more({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: note('w') });
  assert.equal(look(), 'running', '刚报完成，Claude 马上要接着说');
  more(says(id, note('w')));
  assert.equal(look(), 'running');
  more(ends(id));
  assert.equal(look(), 'finished');
  look();
  assert.deepEqual(rang(), ['done']);
});

test('渲染这类命令跑完，还有问题等你回答时也响一声「完成」', () => {
  const id = 'render';
  put(main(id), [says(id, '渲染')]);
  const { look, rang } = watch(id);
  look();
  const more = (...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  more(uses(id, 'Bash', { command: 'render.sh', run_in_background: true }, 0), gets(id, 'Bash', 'Command running in background with ID: b1. Output is being written to: /tmp/x', 0),
    uses(id, 'mcp__ccd_turn__wrap_up', { recap: 'x', ask: '封面用哪张？' }, 0), gets(id, 'mcp__ccd_turn__wrap_up', 'ok', 0), ends(id));
  assert.equal(look(), 'waiting');
  more(says(id, note('b1')));
  assert.equal(look(), 'waiting');
  more(ends(id));
  assert.equal(look(), 'waiting');
  look();
  assert.deepEqual(rang().at(-1), 'done');
  assert.equal(rang().filter((kind) => kind === 'wait').length, 1);
});

test('有问题等你、后台好几件事先后跑完：只在最后响一次「完成」；中途清掉问题也还显示在跑', () => {
  const id = 'many';
  put(main(id), [says(id, '做')]);
  const { look, rang } = watch(id);
  look();
  const more = (...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  for (const a of ['m1', 'm2', 'm3']) more(uses(id, 'Agent', {}, 0), gets(id, 'Agent', LAUNCHED(a), 0));
  more(uses(id, 'mcp__ccd_turn__wrap_up', { recap: 'x', ask: '用哪版？' }, 0), gets(id, 'mcp__ccd_turn__wrap_up', 'ok', 0), ends(id));
  assert.equal(look(), 'waiting');
  for (const a of ['m1', 'm2', 'm3']) {
    assert.equal(claude(id).running, true);
    assert.deepEqual(rang(), ['wait']);
    more(says(id, note(a)));
    look();
    more(ends(id));
    look();
  }
  assert.deepEqual(rang(), ['wait', 'done']);
});

test('上一个问题还没回，后台那轮又问了新的：响「等你」，不当成「完成」', () => {
  const id = 'twice';
  put(main(id), [says(id, '做', 5000)]);
  const { look, rang } = watch(id);
  look();
  const more = (...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  more(uses(id, 'Agent', {}, 4000), gets(id, 'Agent', LAUNCHED('n'), 4000), uses(id, 'mcp__ccd_turn__wrap_up', { recap: 'x', ask: '用哪版？' }, 3000), gets(id, 'mcp__ccd_turn__wrap_up', 'ok', 3000), ends(id, 3000));
  look();
  more(says(id, note('n'), 2000));
  look();
  more(uses(id, 'AskUserQuestion', {}, 1000));
  assert.equal(look(), 'waiting');
  look();
  assert.deepEqual(rang(), ['wait', 'wait']);
});

test('子 agent 报完成时主会话正在说最后一段：说完到接话之间看一眼，也不多响', () => {
  const id = 'talking';
  put(main(id), [says(id, '做')]);
  const { look, rang } = watch(id);
  look();
  const more = (...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  more(uses(id, 'Agent', {}, 0), gets(id, 'Agent', LAUNCHED('t'), 0));
  more({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(Date.now() - 20_000).toISOString(), content: note('t') });
  more(ends(id));
  assert.equal(look(), 'running');
  more(says(id, note('t')), ends(id));
  assert.equal(look(), 'finished');
  assert.deepEqual(rang(), ['done']);
});

test('Codex：主对话停了，它派出去的（包括再往下派的）还在跑，就算在跑', () => {
  const thread = (id, events, { parent, ago = 0 } = {}) => put(path.join(codexDay, `rollout-${id}.jsonl`), [
    { type: 'session_meta', ordinal: 0, timestamp: new Date().toISOString(), payload: { id, cwd: '/x', thread_source: parent ? 'subagent' : 'user', source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : 'vscode' } },
    ...events.map((type, i) => ({ type: 'event_msg', ordinal: i + 1, timestamp: new Date().toISOString(), payload: { type } })),
  ], ago);
  const RUN = ['task_started'], DONE = ['task_started', 'task_complete'];
  thread('m1', DONE); thread('c1', RUN, { parent: 'm1' });
  thread('m2', DONE); thread('c2', DONE, { parent: 'm2' }); thread('g2', RUN, { parent: 'c2' });
  thread('m3', DONE); thread('c3', RUN, { parent: 'm3', ago: 45 * MINUTE });
  thread('m4', DONE); thread('c4', DONE, { parent: 'm4' });
  thread('m5', DONE, { ago: 2 * MINUTE }); thread('c5', ['task_started', 'turn_aborted'], { parent: 'm5' });
  thread('m6', RUN); thread('c6', RUN, { parent: 'm6' });
  thread('m7', DONE, { ago: 2 * MINUTE }); thread('c7', DONE, { parent: 'm7', ago: 2 * MINUTE }); thread('g7', ['task_started', 'turn_aborted'], { parent: 'c7' });
  for (let i = 0; i < 30; i++) put(path.join(codexDay, `rollout-exec${i}.jsonl`), [{ type: 'session_meta', payload: { id: 'x' + i, cwd: '/x', source: 'exec', originator: 'codex_exec' } }]);   // 别的程序派的活，不占地方
  const now = new Map(readCodexSessions().map((s) => [s.id, s]));
  assert.deepEqual(Object.fromEntries([...now].sort().map(([id, s]) => [id, s.running])), { m1: true, m2: true, m3: false, m4: false, m5: false, m6: true, m7: false });
  assert.deepEqual(['m1', 'm6'].map((id) => Boolean(now.get(id).backgroundOnly)), [true, false]);
  assert.deepEqual(['m4', 'm5', 'm7'].map((id) => now.get(id).quietEnd), [false, true, true], '子任务没做完就停了，不当成完成');
});
