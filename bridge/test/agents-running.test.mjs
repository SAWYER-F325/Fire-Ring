// 主会话停了、派出去的子 agent 还在跑：算在跑；跑完 Claude 接着说完，才响一次「完成」。
// （2026-12-28 用户：主会话没有新变动，但子 agent 还在后台跑，要认得出来。）
// 渲染这类后台命令，只要进程还在就算在跑，跑几个小时也一样。
// （2027-01-02 用户：我明显还有任务在跑，刘海怎么什么都不显示了？三个渲染都跑过了一小时。）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { useHome, WINDOWS } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-agents-'));
useHome(home);
Object.assign(process.env, { CODEX_HOME: path.join(home, '.codex'), FIRE_RING_DATA_DIR: path.join(home, 'data') });
const project = path.join(home, '.claude', 'projects', 'p');
const codexDay = path.join(home, '.codex', 'sessions', '2026', '01', '01');
for (const dir of [project, codexDay]) fs.mkdirSync(dir, { recursive: true });
const { readClaudeSessions, readCodexSessions } = await import('../src/providers.mjs');
const { _test: commands } = await import('../src/commands.mjs');
const { staysUp } = await import('../src/stays-up.mjs');
const { createTracker, statusOf, stopShows } = await import('../src/status.mjs');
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
    for (const s of list) Object.assign(s, { turnEndedAt: tracker.endedAt(s.id), status: statusOf({ ...s, stopped: stopShows(s), finished: tracker.finishedAt(s.id) !== null }) });
    alerts.observe(list);
    return list[0]?.status;
  };
  return { look, rang: () => alerts.latest().events.map((e) => e.kind) };
}

// 系统说哪些命令的进程还在、哪些对话的 Claude 开着：先当作问不到，检查里再说。
let [going, open] = [null, null];
const fake = { written: async () => going && new Map(going.map((id) => [id, ''])), claudes: async () => open };
const real = { ...commands.source, beingWritten: commands.beingWritten };
Object.assign(commands.source, fake);
const ask = async () => { await commands.look(); await commands.look(); [going, open] = [null, null]; };   // 连着两次没看到才算
const still = (...ids) => { going = ids; open ??= new Map(); return ask(); };   // 没说 Claude 开着，就是开它的那个已经关了
/** 命令转到后台的回执；`task` 是它的编号。 */
const went = (id, task, ago = 0, text = `Command running in background with ID: ${task}.`) => ({ ...gets(id, 'Bash', text, ago), toolUseResult: { stdout: '', backgroundTaskId: task } });
/** 开一条后台命令（编号是 b 加对话名），`ago` 前主会话就说完了。 */
function ran(id, command, { ago, input = { run_in_background: true }, then = [ends(id, ago)] }) {
  put(main(id), [says(id, '做', ago), uses(id, 'Bash', { command, ...input }, ago), went(id, 'b' + id, ago), ...then], ago);
}
const clear = () => { for (const file of fs.readdirSync(project)) if (file.endsWith('.jsonl')) fs.rmSync(path.join(project, file)); };   // 名单只列 24 个
const seenToEnd = { skip: WINDOWS && 'Windows 上看不到它什么时候完' };

test('渲染跑了几个小时，进程还在就算在跑；进程没了才不算', seenToEnd, async () => {
  ran('film', 'sh render.sh', { ago: 170 * MINUTE });
  ran('dead', 'sh render.sh', { ago: 30 * MINUTE });
  ran('took', 'sh render.sh', { ago: 90 * MINUTE, input: {} });                            // 没要求在后台，跑太久自己转过去的
  ran('cut', 'sh render.sh', { ago: 90 * MINUTE, then: [] });                              // 话说到一半，Claude 就被关了
  const ids = ['film', 'dead', 'took', 'cut'];
  const running = () => ids.filter((id) => claude(id).running);
  assert.deepEqual(running(), ['dead'], '还没问到系统之前，一小时内的先算');
  going = ['bfilm', 'btook', 'bcut'];
  await commands.look();
  assert.deepEqual(running(), ids, '一次没看到不作数');
  await ask();
  assert.deepEqual(running(), ['film', 'took', 'cut']);
  await ask();                                                                             // 这次没问到：照旧
  assert.deepEqual(running(), ['film', 'took', 'cut']);
  assert.ok(claude('film').backgroundOnly);
});

// 名单只留最近动过的 24 个对话，而渲染的几个小时里对话本身一个字也不写。
test('渲染跑着的时候，别的对话再多、过了一天，也不会被挤出名单；跑完照样响「完成」', seenToEnd, async () => {
  ran('old', 'sh render.sh', { ago: 1000 });
  const old = watch('old');
  old.look();
  await still('bold');
  assert.equal(old.look(), 'running');
  touch(main('old'), 26 * 60 * MINUTE);
  for (let i = 0; i < 30; i++) put(main('newer' + i), [says('newer' + i, '做'), ends('newer' + i)]);
  assert.equal(old.look(), 'running');
  await still();
  assert.equal(old.look(), 'finished');
  assert.equal(old.look(), 'finished', '跑完以后还列着，等你看');
  assert.deepEqual(old.rang(), ['done']);
});

test('Fire Ring 重开以后，排在 24 个以外、还在渲染的老对话也找得回来；光开着没活的不翻出来', async () => {
  for (const id of ['back', 'quiet']) ran(id, id === 'back' ? 'sh render.sh' : 'python3 -m http.server 1', { ago: 26 * 60 * MINUTE });
  assert.deepEqual([claude('back'), claude('quiet')], [undefined, undefined]);
  for (let i = 0; i < 2; i++) {
    going = ['bback'];
    open = new Map(['back', 'quiet'].map((id) => [id, 0]));
    await commands.look();
    claude('back');
  }
  await commands.look();
  assert.equal(claude('back')?.running, true);
  assert.equal(claude('quiet'), undefined);
  clear();
});

test('刚打开时电脑太忙、没查到的，过一会儿再查，查到为止', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { openConversations, _test } = await import('../src/commands.mjs?fresh');   // 刚打开，什么都没查过
  const asked = [];
  let answer = null;
  const reply = (which) => async () => { asked.push(which); return answer && new Map([['b1', 'talk']].map(([id, session]) => (which === 'written' ? [id, session] : [session, 0]))); };
  Object.assign(_test.source, { written: reply('written'), claudes: reply('claudes') });
  const has = async () => { openConversations(); await new Promise((resolve) => setImmediate(resolve)); return openConversations().has('talk'); };
  assert.equal(await has(), false);
  answer = true;
  assert.equal(await has(), false, '刚查过，先等等');
  t.mock.timers.tick(16_000);
  assert.equal(await has(), true);
  t.mock.timers.tick(16_000);
  await has();
  assert.equal(asked.length, 4, '查到了就不再为这个查');
});

test('一直开着的服务不算在跑，换什么写法都一样：算进去的话，那个对话再也不响「完成」', () => {
  // 一行一类，用 | 隔开。
  const stays = `npm run dev|npm start|pnpm dev --port 3000|npm.cmd run dev|npm run docs:dev|npm run dev:web|npm run tauri dev|npm run build && npm run preview|cd web; npm run dev > /tmp/dev.log 2>&1
pnpm --filter web dev|pnpm -C web dev|npm --prefix web run dev|npm -w web run dev|npm run dev --prefix web|yarn workspace web dev|yarn --cwd web dev|pnpm exec next dev|yarn dlx serve
npx turbo run dev|npx nx run web:dev|nx serve web|make dev|just dev|deno task dev|composer run dev|bin/dev|bash -lc "npm run dev"
npx vite|npx vite --host|npx --no-install vinext dev --port 4391|npx wrangler pages dev|npx tauri dev|npx convex dev|vercel dev|hugo server|npx ng serve|mkdocs serve
npx tsx watch src/index.ts|cargo watch -x run|dotnet watch|tsc -w|tsc --watch|npx jest --watchAll|node --watch a.js|watch -n 5 ls
docker compose up|docker compose -f a.yml up --build|docker-compose up|python manage.py runserver|bundle exec rails server|rails s|php -S localhost:8000|flask --app app run|FLASK_ENV=dev flask run|streamlit run a.py|jupyter lab|uv run fastapi dev|uv run uvicorn a:b|python3 -m uvicorn a:b
npx http-server|npx live-server .|npx json-server db.json|npx serve -s build|python3 -m http.server 8765 --bind 127.0.0.1|cd /x && exec python3 -I -m http.server 1|python3 -c "import http.server as h; h.test()"
exec python3 /tmp/serve8767.py|python3 shot_server.py|exec caffeinate -is ../bin/python -I 隔空/服务.py 8790 > 服务.out 2>&1|node dist/server.mjs|bun server.ts|python app.py
php artisan serve|ollama serve|firebase emulators:start|npx react-native start|npx @11ty/eleventy --serve|cargo tauri dev|npx prisma studio|./gradlew bootRun|mvn spring-boot:run|mix phx.server|stripe listen --forward-to localhost:3000|kubectl port-forward svc/api 8080:80
npx wrangler@latest dev|npx vite@latest|pnpm vite --port 3000|yarn nodemon x.js|./dev.sh|bash scripts/dev.sh|node scripts/dev.mjs|node -r dotenv/config server.js|node server/index.js|npx webpack -w
timeout 600 npm run dev|npx cross-env PORT=3001 next dev|npx dotenv -e .env.local -- next dev|conda run -n ml uvicorn main:app|npx concurrently "npm run server" "npm run client"|cmd /c "npm run dev"|tmux new -s dev -d 'npm run dev'
docker logs -f web|docker compose logs -f api|npm run dev & wait|tail -f x.log|tail -n 50 -f x.log|caffeinate -i -s -t 14400|ngrok http 3000|ssh -N -L 1:a:2 b`.split(/[|\n]/);
  // 名字里带这些字、其实会跑完的活。
  const work = `node render.mjs 2>/dev/null|npx vite build|rm -rf node_modules/.vite && npm run build|sh ~/phone/watch.sh|python3 build.py --preview -o a.pptx|git checkout dev && make|git push origin dev|caffeinate -i sh render.sh|until [ -s a.mp4 ]; do sleep 20; done
npm run build -- --mode dev|npm run build:dev|npm run render:preview|npm install --save-dev vite|npm i serve|npx turbo run build --filter=web|docker build -t app:dev .|docker compose up -d|docker compose build|npx jest --watchAll=false
pnpm --filter server build|npm run build -w server|yarn workspace server test|npx nx build server|make server|bun test server|npx vitest run server|docker compose up --abort-on-container-exit|nginx -t|node --check server.js|bash scripts/update-server.sh|redis-server --version
git commit -m "fix: npm run dev (watch)"|claude -p "fix the server; npm run dev should work"|npm run dev & sleep 5; npx playwright test; kill %1|gh pr checks 12 --watch|uv run pytest tests/server.py|timeout 60 cat server.py|colima start|dotnet run --project tools/ReportGenerator|nix develop -c make|helm upgrade web ./chart -n dev|pm2 start app.js|make start|sh tools/all.sh dev|[ $((now - start)) -gt 60 ]|npx electron drive.mjs|watch=1 node render.mjs
node build-server.js|npx esbuild src/server.ts --bundle --outfile=a.js|node --test test/server.mjs|pytest tests/server_test.py|npx playwright test tests/server.ts|bash scripts/deploy-server.sh|cp src/server.js dist/server.js|python3 gen.py --keys tag/serve,tag/door|npx remotion render src/index.ts a.mp4`.split(/[|\n]/);
  assert.deepEqual(stays.filter((command) => !staysUp(command)), [], '这些是服务');
  assert.deepEqual(work.filter(staysUp), [], '这些是活');
  const start = performance.now();
  for (const long of ['npm ' + '--a b '.repeat(20_000), 'npm' + ' -a'.repeat(50_000), "a'".repeat(100_000)]) staysUp(long);
  assert.ok(performance.now() - start < 2000, '命令再长也不能卡住后台');
  ran('server', 'pnpm --filter web dev', { ago: 2 * MINUTE });
  ran('render', 'npx vite build', { ago: 2 * MINUTE });
  assert.deepEqual([claude('server').running, claude('render').running], [false, true]);
  clear();
});

test('看记录、翻日志时印出「转到后台了」那句话，不算开了后台命令', () => {
  for (const command of ['cat old.log', 'sh render.sh']) {
    put(main('cited'), [says('cited', '看看'), uses('cited', 'Bash', { command }, 0),
      gets('cited', 'Bash', 'Command running in background with ID: bcited. Output is being written to: /tmp/tasks/bcited.output', 0), ends('cited')]);
    assert.equal(claude('cited').running, false);
  }
});

test('Claude 重启过、没人报完成的渲染：跑完响一次「完成」；Fire Ring 打开前就完了的不响', seenToEnd, async () => {
  ran('alone', 'sh render.sh', { ago: 170 * MINUTE });
  ran('cutoff', 'sh render.sh', { ago: 170 * MINUTE, then: [] });
  ran('before', 'sh render.sh', { ago: 30 * MINUTE });
  const all = ['alone', 'cutoff', 'before'].map(watch);
  const look = () => all.map((one) => one.look());
  look();
  await still('balone', 'bcutoff');
  assert.deepEqual(look(), ['running', 'running', 'idle']);
  going = [];
  await commands.look();
  assert.deepEqual(look(), ['running', 'running', 'idle'], '也许 Claude 马上就报完成，再看一次');
  await ask();
  assert.deepEqual(look(), ['finished', 'finished', 'idle']);
  look();
  assert.deepEqual(all.map((one) => one.rang()), [['done'], ['done'], []]);
});

test('Claude 还开着的：渲染停了等它自己报，只响一次；一分钟还不报的是你停掉的，安静收起', seenToEnd, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const id of ['late', 'killed']) ran(id, 'sh render.sh', { ago: 90 * MINUTE });
  const all = ['late', 'killed'].map(watch);
  const look = () => all.map((one) => one.look());
  const seen = async (...ids) => { open = new Map([['late', 0], ['killed', 0]]); await still(...ids); };
  look();
  await seen('blate', 'bkilled');
  assert.deepEqual(look(), ['running', 'running']);
  await seen();
  t.mock.timers.tick(40_000);
  await seen();
  assert.deepEqual(look(), ['running', 'running']);
  fs.appendFileSync(main('late'), [says('late', note('blate')), ends('late')].map((l) => JSON.stringify(l) + '\n').join(''));
  assert.deepEqual(look(), ['finished', 'running']);
  t.mock.timers.tick(30_000);
  await seen();
  assert.deepEqual(look(), ['finished', 'idle']);
  look();
  assert.deepEqual(all.map((one) => one.rang()), [['done'], []]);
});

test('退出 Claude，后台的活跟着一起停了：不算跑完，不响；马上又开一个也一样', seenToEnd, async () => {
  for (const id of ['quit', 'reopen']) ran(id, 'sh render.sh', { ago: 2000 });
  const all = ['quit', 'reopen'].map(watch);
  const look = () => all.map((one) => one.look());
  look();
  open = new Map([['quit', 0], ['reopen', 0]]);
  await still('bquit', 'breopen');
  assert.deepEqual(look(), ['running', 'running']);
  open = new Map([['reopen', Date.now()]]);
  await still();
  assert.deepEqual(look(), ['idle', 'idle']);
  assert.deepEqual(all.flatMap((one) => one.rang()), []);
});

test('认不出的服务开着，你让 Claude 去后台做的事做完了：照样响；先后两件只在都做完时响', seenToEnd, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const add = (id, ...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  ran('both', 'go run .', { ago: 70 * MINUTE });
  const one = watch('both');
  one.look();
  const step = async (...lines) => { add('both', ...lines); one.look(); t.mock.timers.tick(6000); return one.look(); };
  const sends = (agent) => [uses('both', 'Agent', {}, 0), gets('both', 'Agent', LAUNCHED(agent), 0)];
  await still('bboth');
  for (const agent of ['aone', 'atwo']) put(agentLog('both', agent), [{}]);
  assert.equal(await step(says('both', '派两个人去查'), ...sends('aone'), ...sends('atwo'), ends('both')), 'running');
  assert.equal(await step(says('both', note('aone')), ends('both')), 'running');
  assert.deepEqual(one.rang(), [], '还有一件没做完');
  await step(says('both', note('atwo')), ends('both'));
  assert.deepEqual(one.rang(), ['done']);
  assert.equal(one.look(), 'running', '服务还开着');
});

test('刚答完又发一句、马上按停：不多响', seenToEnd, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const add = (id, ...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  ran('esc', 'sh render.sh', { ago: 2000 });
  const one = watch('esc');
  one.look();
  await still('besc');
  for (const lines of [[says('esc', '问一句')], [ends('esc')], [says('esc', '再问')], [says('esc', '[Request interrupted by user]')]]) {
    t.mock.timers.tick(1000);
    add('esc', ...lines);
    one.look();
  }
  t.mock.timers.tick(6000);
  one.look();
  assert.deepEqual(one.rang(), ['done']);
});

test('做到一半，后台命令刚报完就被额度打断：不响「完成」', seenToEnd, async () => {
  const id = 'midway';
  ran(id, 'npm test', { ago: 2000, then: [] });
  const one = watch(id);
  const add = (...lines) => { fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join('')); return one.look(); };
  assert.equal(add(says(id, '接着改'), uses(id, 'Edit', {}, 0)), 'running');
  add({ type: 'attachment', sessionId: id, timestamp: new Date().toISOString(), attachment: { type: 'queued_command', prompt: note('b' + id) } });
  assert.equal(add({ ...row(id, 'assistant', [{ type: 'text', text: '额度用完' }], 0), isApiErrorMessage: true, apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: Date.now() / 1000 + 3600 } } }), 'stopped');
  one.look();
  assert.deepEqual(one.rang(), []);
});

test('重开 Claude 时补来一句「那件活停掉了」：没在干活，不显示「在跑」，也不响', seenToEnd, () => {
  ran('again2', 'sh render.sh', { ago: 2000 });
  const one = watch('again2');
  assert.equal(one.look(), 'running');
  const queued = (status) => ({ type: 'queue-operation', operation: 'enqueue', sessionId: 'again2', timestamp: new Date().toISOString(), content: note('bagain2').replace('completed', status) });
  // 真实的先后：退出时记一句 killed，重开时先排一句 stopped，再送进对话。
  for (const line of [queued('killed'), queued('stopped'), says('again2', note('bagain2').replace('completed', 'stopped'))]) {
    fs.appendFileSync(main('again2'), JSON.stringify(line) + '\n');
    assert.notEqual(one.look(), 'running');
  }
  one.look();
  assert.deepEqual(one.rang(), []);
});

test('活被停掉或没做成，报告排着队没人接：不响「完成」；之后 Claude 说完一轮照样响', seenToEnd, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const queued = (id, status) => ({ type: 'queue-operation', operation: 'enqueue', sessionId: id, timestamp: new Date().toISOString(), content: note('b' + id).replace('completed', status) });
  const add = (id, ...lines) => { fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join('')); touch(main(id), 0); };
  for (const [id, status, rings] of [['stopped', 'killed', []], ['ended', 'stopped', []], ['broken', 'failed', []], ['well', 'completed', ['done']]]) {
    ran(id, 'sh render.sh', { ago: 2000 });
    const one = watch(id);
    assert.equal(one.look(), 'running');
    add(id, queued(id, status));
    t.mock.timers.tick(6000);
    one.look();
    one.look();
    assert.deepEqual(one.rang(), rings, status);
    if (rings.length) continue;
    add(id, says(id, '接着做'));
    assert.equal(one.look(), 'running');
    t.mock.timers.tick(3000);
    add(id, ends(id));
    one.look();
    t.mock.timers.tick(6000);
    one.look();
    one.look();
    assert.deepEqual(one.rang(), ['done'], status + '，后来说完的那轮');
  }
});

test('渲染跑着时你又问了一句：答完响一次，接着显示「在跑」；渲染真跑完再响一次', seenToEnd, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const add = (id, ...lines) => fs.appendFileSync(main(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  const later = () => t.mock.timers.tick(6000);
  ran('chat', 'sh render.sh', { ago: 90 * MINUTE, then: [] });
  add('chat', says('chat', '顺便问一句'));
  const chat = watch('chat');
  assert.equal(chat.look(), 'running');
  await still('bchat');                       // 说话的时候也在问
  add('chat', ends('chat'));
  assert.equal(chat.look(), 'finished');
  later();
  assert.equal(chat.look(), 'running', '渲染还在跑');
  assert.deepEqual(chat.rang(), ['done']);
  await still();
  assert.equal(chat.look(), 'finished');
  chat.look();
  assert.deepEqual(chat.rang(), ['done', 'done']);

  // 开渲染的那一轮说完，还有另一个渲染报完 Claude 接着说的那几句，都不是你问的：不响。
  ran('two', 'sh render.sh', { ago: 2000 });
  const two = watch('two');
  assert.equal(two.look(), 'running');
  add('two', says('two', note('other')), ends('two'));
  assert.equal(two.look(), 'running');
  later();
  assert.equal(two.look(), 'running');
  assert.deepEqual(two.rang(), []);
});

test('看名字认不出的服务一直开着：之后每问一句，答完照样响', seenToEnd, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  ran('unknown', 'node index.js', { ago: 3 * 60 * MINUTE });
  const one = watch('unknown');
  one.look();
  for (let i = 0; i < 3; i += 1) {
    await still('bunknown');
    for (const line of [says('unknown', '改一下'), ends('unknown')]) {
      fs.appendFileSync(main('unknown'), JSON.stringify(line) + '\n');
      one.look();
    }
    t.mock.timers.tick(6000);
    assert.equal(one.look(), 'running');
  }
  assert.deepEqual(one.rang(), ['done', 'done', 'done']);
});

test('额度用完停着，后台的渲染跑完也响「完成」，不管是 Claude 报的还是看到它停的；状态仍是待续', async () => {
  const limit = (id) => [{ ...row(id, 'assistant', [{ type: 'text', text: "You've hit your session limit" }], 0),
    isApiErrorMessage: true, apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: Math.round(Date.now() / 1000) + 3600 } } }];
  const look = async (id) => {
    const tracked = watch(id);
    assert.equal(tracked.look(), 'running');
    return tracked;
  };
  ran('told', 'sh render.sh', { ago: 1000, then: limit('told') });
  const told = await look('told');
  fs.appendFileSync(main('told'), [says('told', note('btold')), ...limit('told')].map((l) => JSON.stringify(l) + '\n').join(''));
  assert.equal(told.look(), 'stopped');
  told.look();
  assert.deepEqual(told.rang(), ['done']);
  // 跑完后 Claude 已经接着往下做，才被额度打断；或者那件活没做成：都不是「完成」。
  const reply = row('went', 'assistant', [{ type: 'text', text: '接着改' }], 0, { stop_reason: 'tool_use' });
  for (const [id, between] of [['went', [says('went', note('bwent')), reply]], ['failed', [says('failed', note('bfailed').replace('completed', 'failed'))]]]) {
    ran(id, 'sh render.sh', { ago: 1000, then: limit(id) });
    const one = await look(id);
    fs.appendFileSync(main(id), [...between, ...limit(id)].map((l) => JSON.stringify(l) + '\n').join(''));
    assert.equal(one.look(), 'stopped');
    one.look();
    assert.deepEqual(one.rang(), []);
  }
  if (WINDOWS) return;
  ran('seen', 'sh render.sh', { ago: 5 * MINUTE, then: limit('seen') });
  const seen = await look('seen');
  await still('bseen');
  await still();
  assert.equal(seen.look(), 'stopped');
  seen.look();
  assert.deepEqual(seen.rang(), ['done']);
});

test('真的开一个进程：在写的认得出，停了就没了', { skip: WINDOWS && 'Windows 上看的是 Claude 还开着没有' }, async (t) => {
  const id = 'breal' + process.pid;   // 系统里的全看得到，别和同时跑的另一份检查撞名
  const file = path.join(home, 'talk', 'tasks', id + '.output');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = fs.openSync(file, 'w');
  const child = spawn('/bin/sleep', ['30'], { stdio: ['ignore', out, out] });
  fs.closeSync(out);
  const reader = spawn('/usr/bin/tail', ['-f', file], { stdio: 'ignore' });
  // 整个循环写进日志：外壳自己的输出先挪到别的编号上，跑完再挪回来。
  const loopFile = path.join(home, 'talk', 'tasks', id + 'loop.output');
  const loopOut = fs.openSync(loopFile, 'w');
  const loop = spawn('/bin/zsh', ['-c', `for i in 1 2 3; do sleep 10; done > ${path.join(home, 'loop.log')} 2>&1; true`], { stdio: ['ignore', loopOut, loopOut], detached: true });
  fs.closeSync(loopOut);
  t.after(() => { child.kill('SIGKILL'); reader.kill(); process.kill(-loop.pid, 'SIGKILL'); });
  const written = async () => await real.written() ?? await real.written() ?? await real.written();   // 电脑很忙时会超时，再问
  await new Promise((resolve) => setTimeout(resolve, 300));
  const now = await written();
  assert.deepEqual([now.get(id), now.get(id + 'loop')], ['talk', 'talk']);
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.ok(!(await written()).has(id), '只是有人在看它，不算在跑');
});

test('公司电脑不让查进程：当作问不到，后台不能跟着崩', { skip: WINDOWS && 'Windows 上不查进程' }, async () => {
  assert.equal(await real.beingWritten(() => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }); }), null);
  assert.equal(await real.beingWritten((file, args, options, done) => done(Object.assign(new Error('x'), { code: 'ENOENT' }), '')), null);
});

// Windows 上都这样看；Mac 上只有 exec … > 文件 这样看：它把自己换掉，输出文件没人拿着了。
test('查不到进程的，看开它的那个 Claude 还开着没有；关了不等于跑完，不响', async () => {
  const dir = path.join(home, '.claude', 'sessions');
  const command = 'cd a && exec caffeinate -i python3 pack.py \\\n full > full.log 2>&1';
  for (const id of ['stay', 'closed', 'again']) ran(id, command, { ago: 90 * MINUTE });
  ran('just', command, { ago: 2000 });
  const entry = (name, pid, sessionId, ago) => put(path.join(dir, name + '.json'), [{ pid, sessionId, startedAt: Date.now() - ago }]);
  entry('a', process.pid, 'stay', 120 * MINUTE);
  entry('b', 2 ** 30, 'closed', 120 * MINUTE);                    // 没有这个进程
  entry('c', process.pid, 'again', 10 * MINUTE);                  // 关过又开的
  entry('d', process.pid, 'just', 120 * MINUTE);
  fs.writeFileSync(path.join(dir, 'half.json'), '{"pid":');
  const all = ['stay', 'closed', 'again', 'just'].map(watch);
  const look = () => all.map((one) => one.look());
  look();
  open = await real.claudes();
  await ask();
  assert.deepEqual(look(), ['running', 'idle', 'idle', 'running']);
  for (const name of ['a', 'd']) fs.rmSync(path.join(dir, name + '.json'));
  open = await real.claudes();
  await ask();
  assert.deepEqual(look(), ['idle', 'idle', 'idle', 'idle']);
  assert.deepEqual(all.flatMap((one) => one.rang()), []);
  ran('atonce', command, { ago: 2000 });                          // 刚开始跑，还没来得及看一眼，Claude 就关了
  const atonce = watch('atonce');
  assert.equal(atonce.look(), 'running');
  open = new Map();
  await ask();
  assert.equal(atonce.look(), 'idle');
  assert.deepEqual(atonce.rang(), []);
});

test('问不到系统的那一样，不连累另一样', seenToEnd, async () => {
  ran('seen2', 'sh render.sh', { ago: 90 * MINUTE });
  claude('seen2');
  [going, open] = [['bseen2'], null];
  await commands.look();
  assert.equal(claude('seen2').running, true);
});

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
  more(uses(id, 'Bash', { command: 'render.sh', run_in_background: true }, 0), went(id, 'b1'),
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
