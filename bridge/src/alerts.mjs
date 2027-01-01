// 刘海之外的提醒：任务开始等你、一轮做完、一直没处理、额度变低、用尽或恢复时，产生一条提醒。
// 提醒交给 App 去响铃和发系统通知；这里只决定要不要提醒、用哪个声音、写什么字。
//
// 只记录状态和标题，不读对话内容。第一次读取只当基线，重启不会把旧任务再提醒一遍。
import { readConfig } from './config.mjs';
import { folderName } from './platform.mjs';
import { limitScopes, usedUpLimits } from './quota.mjs';
import { GROUPS } from './antigravity-usage.mjs';
import { resumeUrl } from './status.mjs';

export const MAX_REMINDERS = 3;
const QUOTA_CHECK_MS = 5_000;
const SAME_WINDOW_MS = 10 * 60_000;
const SAME_REFUSAL_MS = 90_000;          // 不同来源说的同一次拒绝，重置时间都来自服务器，只差几十秒
const SETTLE_MS = 8_000;   // 额度刚用完时，正在跑的任务要几秒才陆续停下
const NEWS_MS = 2 * 60_000;
const RECOVER_GRACE_MS = 30_000;         // 重置时间每次读到会差几十秒，晚一点再说「恢复了」
const RECOVER_LATE_MS = 12 * 3600_000;   // 电脑关着错过的，半天内打开还说一声
const KEEP = 20;

const TOOL_NAME = {
  claude: 'Claude Code',
  codex: 'Codex',
  dsh: 'DeepSeek',
  antigravity: 'Antigravity',
  cursor: 'Grok Build',
  grok: 'Grok',
};
const WINDOW_NAME = { five_hour: '5 小时', weekly: '每周' };
const USED_UP_NAME = { five_hour: ' 5 小时额度', weekly: ' 每周额度', monthly: ' 本月额度', billing: ' 本期额度', scoped: ' 有一项额度' };
const toolName = (s) => TOOL_NAME[s.provider] || s.providerName || '任务';
const hhmm = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
// 等了多久：满一小时按小时，满一天按天（刘海和面板里同样写法）
export function spanText(ms) {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60);
  if (h >= 24) return Math.floor(h / 24) + ' 天';
  return h + ' 小时' + (m % 60 ? ' ' + (m % 60) + ' 分' : '');
}
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
// 每周额度要几天后才重置：不是今天的，带上明天或星期几。
function resetAt(ms, nowMs) {
  const day = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = Math.round((day(ms) - day(nowMs)) / 86_400_000);
  const d = new Date(ms);
  const prefix = days <= 0 ? '' : days === 1 ? '明天 ' : days < 7 ? WEEKDAYS[d.getDay()] + ' ' : (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 ';
  return prefix + hhmm(ms);
}

export function createAlerts({
  now = Date.now,
  config = () => readConfig(),
  quotas = () => [],
  deepseekBalance = () => null,
  waitingReset = {},                 // 用尽后在等重置的工具：{ codex: 重置时间 }，重启后接着等
  onWaitingReset = () => {},
} = {}) {
  let seq = 0;
  const events = [];
  const lastStatus = new Map();   // id -> status
  const lastEnded = new Map();    // id -> when its latest turn ended
  const lastAsked = new Map();   // 在等你的那句是什么时候问的
  const reminders = new Map();    // id -> { lastAt, count }
  let primed = false;
  const fired = new Map();        // 提醒过的额度：'codex:low:five_hour' -> 重置时间，'dsh:used' -> true
  let quotaCheckedAt = -Infinity;
  let quotaPrimed = false;
  let balancePrimed = false;
  const resetting = new Map(Object.entries(waitingReset).filter(([, at]) => Number.isFinite(at)));
  const saveResetting = () => onWaitingReset(Object.fromEntries(resetting));
  const read = new Set();         // 读到过的额度：'codex'、'antigravity:gemini'。各自第一次读到的只当基线
  const usedUpSince = new Map();  // 'codex:five_hour' -> 第一次看到用完的时间

  // 一条提醒：声音、通知和文字都按现在的设置定好，App 照做即可。
  function push(kind, { sound, notify, title, plain, body, session = null, plainBody = session ? '点一下回到对话' : body, tasks, resume = null }) {
    const { alerts } = config();
    if (alerts.pausedUntil > now()) return;
    const volume = alerts.muted ? 0 : alerts.volume;
    const wantsSound = sound !== 'none' && volume > 0;
    if (!wantsSound && !notify) return;
    seq += 1;
    events.push({
      seq,
      at: now(),
      kind,
      session,
      sound: wantsSound ? sound : 'none',
      volume,
      notify,
      title: alerts.notify.title ? title : plain,
      body: alerts.notify.title ? body : plainBody,
      ...(tasks && { tasks }),
      ...(resume && { resume }),
    });
    while (events.length > KEEP) events.shift();
    // 只记种类、会话编号和发了什么，不记标题和对话内容
    console.log('[alert] ' + new Date(now()).toISOString().slice(11, 19) + ' #' + seq + ' ' + kind
      + (session ? ' ' + String(session).slice(0, 8) : '')
      + ' 声音=' + (wantsSound ? sound : '无') + ' 通知=' + (notify ? '是' : '否'));
  }

  function tasks(alert, tasksById, { islandEnabled }) {
    const { ids, at } = alert;
    const first = tasksById instanceof Map ? tasksById.get(ids[0]) : tasksById[ids[0]];
    if (!first) return;
    const prefs = config().tasks;
    const count = ids.length;
    const overdue = first.dueAt !== null && first.dueAt <= at;
    push('task', {
      sound: prefs.sound,
      notify: prefs.notify || islandEnabled === false,
      title: count === 1 && overdue ? '到点了：' + first.text : '还有 ' + count + ' 件事放着没做完',
      body: first.text + (count > 1 ? ' 等 ' + count + ' 件' : ''),
      plain: '有事放着没做完',
      plainBody: '点一下看看',
      tasks: ids,
    });
  }

  function sessionAlert(kind, s, extra = '') {
    const { alerts } = config();
    const which = kind === 'done' ? 'done' : 'wait';
    const tool = alerts.tools[s.provider];
    if (tool && !tool[which]) return;
    const name = toolName(s);
    // 没有标题时用项目文件夹名，不把完整路径放进通知。
    const label = s.title || folderName(s.project);
    const text = {
      wait: [name + ' 在等你', name + ' 有 1 个任务在等你'],
      remind: [name + ' 还在等你', name + ' 有 1 个任务还在等你'],
      done: [name + ' 完成了', name + ' 有 1 个任务完成了'],
      stopped: [name + ' 出错停下了', name + ' 有 1 个任务出错停下了'],
    }[kind];
    push(kind, {
      sound: alerts.sounds[which],
      notify: alerts.notify[which],
      title: text[0],
      plain: text[1],
      body: label ? label + extra : extra.replace(/^ · /, ''),
      session: s.id,
    });
  }

  /** 每次读完任务状态后调用。 */
  function observe(sessions) {
    const { alerts } = config();
    const t = now();
    const listed = new Set();
    // 第一次见到就已经在等你的（刚打开、从归档里恢复）：等了多久，就当已经催过几次，不从头再催一遍。
    const alreadyWaited = (s) => ({ lastAt: t, count: alerts.remind > 0 ? Math.floor((t - (s.askedAt ?? s.updatedAt ?? t)) / (alerts.remind * 60_000)) : 0 });
    for (const s of sessions) {
      listed.add(s.id);
      const known = lastStatus.has(s.id);
      const before = lastStatus.get(s.id);
      lastStatus.set(s.id, s.status);
      // 一轮结束（包括你正看着它结束的）：响「完成」。没有这个信息的，看状态变成完成。
      const endedBefore = lastEnded.get(s.id);
      const ended = s.turnEndedAt ?? null;
      lastEnded.set(s.id, ended);
      // 有结束时间的，第一次见到也算：那是很久没列出来、刚回去问完一句的。
      const justEnded = ended !== null ? ended !== endedBefore : known && s.status === 'finished' && before !== 'finished';
      if (s.status !== 'waiting') reminders.delete(s.id);
      if (!primed) {
        if (s.status === 'waiting') reminders.set(s.id, alreadyWaited(s));
        continue;
      }
      // 上一个问题还没回，又问了新的：也是刚开始等你。
      const askedBefore = lastAsked.get(s.id);
      lastAsked.set(s.id, s.status === 'waiting' ? s.askedAt : null);
      const askedAnew = s.status === 'waiting' && Boolean(askedBefore && s.askedAt) && askedBefore !== s.askedAt;
      if (s.status === 'waiting' && (before !== 'waiting' || askedAnew)) {
        reminders.set(s.id, known ? { lastAt: t, count: 0 } : alreadyWaited(s));
        // 第一次见到、却早就在等你的，是从归档里恢复或刚连上的，不是刚发生的。
        if (known || t - (s.askedAt ?? s.updatedAt ?? t) < NEWS_MS) sessionAlert('wait', s);
      } else if (known && s.status === 'stopped' && before !== 'stopped') {
        // 因为额度停下的，由「额度用尽」那条一起说。
        if (s.stop && s.stop.reason === 'error') sessionAlert('stopped', s);
      } else if (justEnded && s.status !== 'stopped') {
        // 也包括还在等你回答时，后台那边跑完了的。
        sessionAlert('done', s);
      } else if (s.status === 'waiting' && alerts.remind > 0) {
        const r = reminders.get(s.id) || { lastAt: t, count: 0 };
        reminders.set(s.id, r);
        if (r.count < MAX_REMINDERS && t - r.lastAt >= alerts.remind * 60_000) {
          r.count += 1;
          r.lastAt = t;
          const waited = t - (s.askedAt || s.updatedAt || t);
          sessionAlert('remind', s, waited >= 60_000 ? ' · 等了 ' + spanText(waited) : '');
        }
      }
    }
    // 归档后从列表里消失的对话，状态要留着：恢复时才知道它没有新动静，不会又响一遍「完成」。
    for (const id of reminders.keys()) if (!listed.has(id)) reminders.delete(id);
    primed = true;
    checkQuota(sessions);
  }

  // 同一个额度窗口的重置时间，每次读到会差几秒；相差不多就当同一个，不重复提醒。
  const sameWindow = (a, b) => a === b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < SAME_WINDOW_MS);

  // Antigravity 两组模型各有额度，可能前后脚重置。分不清是哪组的时候，要对得更紧。
  const sameRefusal = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < SAME_REFUSAL_MS;
  // 被额度停下的任务自己写着是哪一组、几点重置。比额度读数新的以它为准：'antigravity:gemini' → 重置时间。
  let taskWaits = new Map();
  function readTaskWaits(tools, sessions, t) {
    const out = new Map();
    const tool = tools.find((q) => q.id === 'antigravity');
    // 读数只管它包含的那几组；看不出是哪组的任务，要每一组都读到才作数。
    const covers = (scope) => (tool.windows || []).some((w) => w.group === scope);
    const readAt = (scope) => (tool.source === 'cli' && (scope ? covers(scope) : Object.keys(GROUPS).every(covers)) ? tool.observedAt ?? Infinity : 0);
    const listed = (tool?.windows || []).filter((w) => w.group && w.leftPercent <= 0).map((w) => ['antigravity:' + w.group, w.resetsAt]);
    for (const { provider, stop } of tool ? sessions : []) {
      if (provider !== 'antigravity' || stop?.reason !== 'limit' || !(stop.resetsAt > t) || stop.at <= readAt(stop.scope)) continue;
      // 没写明是哪组，但和某一组读到的、或在等的时刻对得上的，就是那一组。
      const same = [...listed, ...resetting].find(([key, at]) => key.startsWith('antigravity:') && sameRefusal(at, stop.resetsAt));
      const own = stop.scope ? 'antigravity:' + stop.scope : same ? same[0] : 'antigravity';
      out.set(own, Math.max(out.get(own) || 0, stop.resetsAt));
    }
    return out;
  }
  // 同一个工具里别的模型组在等的时刻。
  const groupWaits = (id, own) => [...resetting, ...taskWaits].filter(([key]) => key !== own && key.startsWith(id + ':')).map(([, ms]) => ms);
  // 记下在等哪一刻重置。同一次拒绝，知道是哪一组的就记在那一组上。
  function waitUntil(own, until) {
    const [id, scope] = own.split(':');
    const known = resetting.get(own);
    const merge = scope && sameRefusal(resetting.get(id), until);
    if (!until || (!merge && sameWindow(known, until) && until - known < SAME_REFUSAL_MS)) return;
    if (!scope && [...resetting].some(([key, at]) => key.startsWith(id + ':') && sameRefusal(at, until))) return;
    if (merge) resetting.delete(id);
    resetting.set(own, until);
    saveResetting();
  }
  // Antigravity 的拒绝先从日志里读到（不知道是哪组模型，记在 'antigravity' 上），查到各组
  // 剩余后才知道是哪一组。重置时间对得上的是同一次，只说一遍。
  const saidAs = (own, mark) => Number.isFinite(mark) && [...fired].some(([key, at]) => sameRefusal(at, mark)
    && (own.includes(':') ? key === own.split(':')[0] + ':used:scoped' : key.startsWith(own + ':') && key.split(':')[2] === 'used'));

  // 额度：变低时提醒一次，用完时再提醒一次。同一个窗口只提醒一遍，重置后重新算。
  function checkQuota(sessions) {
    const t = now();
    if (t - quotaCheckedAt < QUOTA_CHECK_MS) return;
    quotaCheckedAt = t;
    const { alerts, providers } = config();
    const isNew = (key, mark) => {
      if (fired.has(key) && sameWindow(fired.get(key), mark)) return false;
      fired.set(key, mark);
      return true;
    };
    const send = (title, body, more = {}) => push('quota', { sound: alerts.sounds.wait, notify: true, title, plain: title, body, ...more });

    const tools = quotas();
    taskWaits = readTaskWaits(tools, sessions, t);
    // 先把这次读到还在用尽的各组记下，下面才知道哪组还没恢复。
    for (const q of tools.flatMap(limitScopes)) {
      const own = q.id + ':' + q.scope;
      const out = q.scope ? usedUpLimits(q) : [];
      if (out.length) waitUntil(own, Math.max(taskWaits.get(own) || 0, ...out.map((l) => l.resetsAt || 0)));
    }
    taskWaits = readTaskWaits(tools, sessions, t);   // 知道各组在等什么之后，再对一遍没写明是哪组的
    for (const tool of tools) {
      const at = resetting.get(tool.id);
      const groups = limitScopes(tool);
      if (at === undefined || !groups[0].scope) continue;
      if (groups.some((g) => usedUpLimits(g).some((l) => sameRefusal(l.resetsAt, at)))) {
        resetting.delete(tool.id);   // 查清是哪一组了，由那一组接着等
        saveResetting();
      } else if (t >= at) checkRecovered(tool, tool.id, TOOL_NAME[tool.id], [], sessions, t, send);
    }
    // 在等重置的模型组，这会儿没有它的读数了（命令行一直查不到）：到点照样说。
    for (const [own, at] of [...resetting]) {
      const [id, scope] = own.split(':');
      const tool = tools.find((q) => q.id === id);
      if (!scope || !tool || t < at || taskWaits.has(own) || limitScopes(tool).some((g) => g.scope === scope)) continue;
      const logged = limitScopes(tool)[0].scope ? [] : usedUpLimits(tool).map((l) => l.resetsAt);
      if (logged.some((ms) => sameRefusal(ms, at))) continue;   // 日志里的同一次，马上就到点
      // 日志里还有一次更晚的拒绝，看不出是哪组：可能就是这组，先等着。
      if (!logged.every((ms) => groupWaits(id, own).some((other) => sameRefusal(ms, other)))) continue;
      checkRecovered({ ...tool, scope }, own, TOOL_NAME[id] + ' 的 ' + (GROUPS[scope]?.[0] || scope), [], sessions, t, send);
    }
    for (const q of tools.flatMap(limitScopes)) {
      const all = usedUpLimits(q);
      const own = q.scope ? q.id + ':' + q.scope : q.id;
      const primedHere = quotaPrimed && read.has(own);
      read.add(own);
      const name = TOOL_NAME[q.id] + (q.scopeName ? ' 的 ' + q.scopeName : '');
      for (const kind of ['five_hour', 'weekly', 'monthly', 'billing', 'scoped', 'other']) {
        const key = own + ':' + kind;
        if (!all.some((l) => l.kind === kind)) usedUpSince.delete(key);
        else if (!usedUpSince.has(key)) usedUpSince.set(key, t);
      }
      checkRecovered(q, own, name, all, sessions, t, send);
      // 等几秒再说，好数清楚停下了几个任务。
      const out = all.filter((l) => !primedHere || t - usedUpSince.get(own + ':' + l.kind) >= SETTLE_MS);
      // 没有重置时间的，靠「又能用了」来重新算。
      if (!all.some((l) => l.resetsAt === null)) fired.delete(own + ':used:other');
      // 每一项都记下来；几项一起用完时只提醒一条，按最晚重置的那项写。
      const fresh = out.filter((l) => isNew(own + ':used:' + l.kind, l.resetsAt) && !saidAs(own, l.resetsAt));
      if (fresh.length && alerts.usedUp && primedHere) {
        const last = out.reduce((a, b) => ((b.resetsAt || 0) > (a.resetsAt || 0) ? b : a));
        const stopped = sessions.filter((s) => s.provider === q.id && (s.limitHidden || (s.stop && s.stop.reason === 'limit' && (s.stop.resetsAt ?? t + 1) > t
          // Antigravity 只数写明是被这一组停下的；只有日志、不知道是哪组时按重置时间对。
          && (q.id !== 'antigravity' || (q.scope ? s.stop.scope === q.scope : out.some((l) => sameRefusal(l.resetsAt, s.stop.resetsAt))))))).length;
        send(name + (USED_UP_NAME[last.kind] || ' 额度') + '用尽',
          (stopped ? stopped + ' 个任务停下了，' : '') + (last.resetsAt ? resetAt(last.resetsAt, t) + ' 重置' : '暂时跑不了新任务'));
      }
      if (q.id !== 'codex' || q.state !== 'ok' || !(alerts.codexLow > 0)) continue;
      for (const w of q.windows) {
        const key = 'codex:low:' + w.kind;
        if (w.reset || w.leftPercent > alerts.codexLow) {
          if (w.resetsAt === null) fired.delete(key);
          continue;
        }
        if (!isNew(key, w.resetsAt) || !primedHere) continue;
        if (w.leftPercent <= 0 && alerts.usedUp) continue;   // 已经说了「用尽」
        send('Codex ' + (WINDOW_NAME[w.kind] || '') + '额度剩 ' + Math.max(0, Math.round(w.leftPercent)) + '%',
          w.resetsAt ? resetAt(w.resetsAt, t) + ' 重置' : '');
      }
    }
    for (const [own, until] of taskWaits) waitUntil(own, until);   // 没有读数的那组
    quotaPrimed = true;

    const reading = providers.dsh ? deepseekBalance() : null;
    const balances = reading && Array.isArray(reading.balances) ? reading.balances.filter((b) => Number.isFinite(Number(b.total))) : [];
    if (!balances.length) return;
    const empty = reading.available === false || balances.every((b) => Number(b.total) <= 0);
    const total = Number(balances[0].total);
    const low = alerts.dsLow.on && total < alerts.dsLow.amount;
    if (!empty) fired.delete('dsh:used');
    if (!low) fired.delete('dsh:low');
    const freshEmpty = empty && isNew('dsh:used', true);
    const freshLow = low && isNew('dsh:low', true);
    // 余额要联网查，第一次查到的当基线。
    if (balancePrimed) {
      const money = (n) => (balances[0].currency === 'USD' ? '$' : '¥') + n;
      if (freshEmpty && alerts.usedUp) send('DeepSeek 余额用尽', '充值后才能继续用');
      else if (freshLow) send('DeepSeek 余额只剩 ' + money(total.toFixed(2)), '低于你设的 ' + money(alerts.dsLow.amount) + '，记得充值');
    }
    balancePrimed = true;
  }

  // 用尽的额度重置后说一声，点通知回到最近停下的那个对话。
  // 几项一起用尽的，等最晚的那项也重置了才算恢复。
  function checkRecovered(q, own, name, all, sessions, t, send) {
    const { alerts } = config();
    // 看不出是哪组的那次到点了，日志里剩下的都写明是别的组：照样往下说。
    const due = q.id === 'antigravity' && !q.scope && resetting.get(own) <= t && !taskWaits.has(own)
      && all.every((l) => groupWaits(q.id, own).some((ms) => sameRefusal(ms, l.resetsAt)));
    if ((all.length && !due) || taskWaits.has(own)) {
      waitUntil(own, Math.max(taskWaits.get(own) || 0, ...all.map((l) => l.resetsAt || 0)));
      return;
    }
    if (!resetting.has(own)) return;
    // 又有任务被拒绝了，看不出是哪组：可能就是这组，先等着。那次到点时一起说（见下）。
    if (q.scope && (resetting.get(q.id) <= t
      || (taskWaits.has(q.id) && !groupWaits(q.id, own).some((ms) => sameRefusal(ms, taskWaits.get(q.id)))))) return;
    const until = resetting.get(own);
    const late = t - until;
    // 还没到点就又能用了（加购了额度，或官方提前重置）：是你正在用才读得到，不用再说。
    if (late < 0 && q.state !== 'ok') return;
    // App 第一次来取提醒之前发的会被当成旧的跳过，所以第一次检查先不说。
    if (!quotaPrimed || (late >= 0 && late < RECOVER_GRACE_MS)) return;
    resetting.delete(own);
    // 看不出恢复的是哪组，而另一组还在等：只说有一项。都到点了就一起说，不再各说一遍。
    const partly = q.id === 'antigravity' && !q.scope && groupWaits(q.id, own).some((ms) => ms > t);
    if (q.id === 'antigravity' && !q.scope && !partly) for (const key of [...resetting.keys()]) if (key.startsWith(own + ':')) resetting.delete(key);
    saveResetting();
    // Antigravity 是主动查的：提前恢复了你不一定知道，照样说。
    if ((late < 0 && q.source !== 'cli') || late > RECOVER_LATE_MS || !alerts.usedUp) return;
    const mine = sessions.filter((s) => s.provider === q.id);
    const left = mine.filter((s) => s.status === 'stopped' && s.stop && s.stop.reason === 'limit'
      && (q.id !== 'antigravity' || (q.scope ? s.stop.scope === q.scope : s.stop.scope && s.stop.resetsAt < until + SAME_REFUSAL_MS))).sort((a, b) => b.stop.at - a.stop.at);
    if (q.id !== 'antigravity' && !left.length && mine.some((s) => s.status === 'running')) return;   // 已经接着跑了
    const [latest] = left;
    // 看不出停下的是不是这一组：不说有几个任务，点通知仍打开 Antigravity。
    const unsure = q.id === 'antigravity' ? mine.find((s) => s.status === 'stopped' && s.stop?.reason === 'limit' && !s.stop.scope && !(s.stop.resetsAt > t)) : null;
    const plainBody = !left.length ? (partly ? '可以回去试试停下的任务' : '可以重新跑了') : left.length === 1 ? '有 1 个任务可以接着跑，点一下回到对话' : left.length + ' 个任务可以接着跑，点一下回到最近的一个';
    send(name + (partly ? ' 有一项额度恢复了' : ' 额度恢复了'),
      left.length === 1 && latest.title ? '可以接着跑「' + latest.title + '」，点一下回到对话' : plainBody,
      { sound: alerts.sounds.done, session: (latest ?? unsure)?.id ?? null, resume: latest ? resumeUrl(latest) : null, plainBody });
  }

  return {
    observe,
    tasks,
    /** 最新的序号和最近的提醒，给刘海页面转交 App。 */
    latest: () => ({ seq, events: events.slice() }),
  };
}
