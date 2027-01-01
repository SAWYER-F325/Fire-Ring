import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, TASK_INTERVALS, readConfig } from './config.mjs';
import { replaceFile } from './platform.mjs';

export const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');

const MINUTE = 60_000;
const UNDO_MS = 2 * MINUTE;
const MERGE_MS = 3 * MINUTE;
const KEEP_DONE_MS = 7 * 24 * 60 * MINUTE;
const MAX_IGNORED = 3;

const CHINESE_DIGITS = '一二三四五六七八九';
const COUNT = String.raw`(?:\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])`;
const RELATIVE = String.raw`(?<![\d一二三四五六七八九十.．])(?:(?<halfHour>半)小时|(?<hours>${COUNT})\s*(?:个\s*)?(?<extraHalf>半\s*)?小时|(?<minutes>${COUNT})\s*分钟)\s*后`;
// 钟点：可以带「今天/明天/后天」和「上午/下午/晚上…」，或者合起来说的「明早/今晚/明晚」。
const HOUR = String.raw`\d{1,2}|十[一二]?|[一二两三四五六七八九十]`;
const MINUTE_WORD = String.raw`\d{1,2}|[一二三四五]?十[一二三四五六七八九]?|零?[一二三四五六七八九]`;
const CLOCK = String.raw`(?:(?<compact>今早|明早|今晚|明晚)\s*|(?:(?<day>今天|明天|后天)\s*)?(?:(?<period>早上|上午|中午|下午|傍晚|晚上|凌晨)\s*)?)(?<![\d.．一二两三四五六七八九十])(?<hour>${HOUR})(?:[:：](?<colonMinute>\d{2})(?!\d)|点(?:(?<half>半)|(?<quarter>一刻|三刻)|(?<minute>${MINUTE_WORD})分?)?(?<oclock>钟)?(?![\d一二三四五六七八九十]))`;
const DEFAULT_CLOCK = String.raw`(?<defaultClock>明早|明晚|今晚|明天\s*(?:早上|上午|下午|晚上))(?!\s*[\d一二两三四五六七八九十])`;
const TIME = new RegExp([RELATIVE, CLOCK, DEFAULT_CLOCK].join('|'), 'gu');
// 「前」后面跟着这些字时是另一个词（前台、前面…），不当作「之前」。
const BEFORE = /^\s*(?:之前|以前|前(?!台|往|端|门|方|面|后|提|置|天|几))/u;
const EDGE = /^$|^[\s，,。.;；、!！?？]/u;

function countValue(count) {
  if (/^\d+$/.test(count)) return Number(count);
  if (count === '两') return 2;
  if (count.startsWith('零')) return countValue(count.slice(1));
  if (!count.includes('十')) return CHINESE_DIGITS.indexOf(count) + 1;
  const [tens, ones] = count.split('十');
  return (tens ? CHINESE_DIGITS.indexOf(tens) + 1 : 1) * 10
    + (ones ? CHINESE_DIGITS.indexOf(ones) + 1 : 0);
}

function clockAt(now, dayOffset, hour, minute = 0) {
  const date = new Date(now);
  date.setDate(date.getDate() + dayOffset);
  return date.setHours(hour, minute, 0, 0);
}

const DAY_OFFSET = { 今天: 0, 今早: 0, 今晚: 0, 明天: 1, 明早: 1, 明晚: 1, 后天: 2 };
const EVENING = ['下午', '傍晚', '晚上', '今晚', '明晚'];
const MORNING = ['早上', '上午', '凌晨', '今早', '明早'];

function clockDueAt(g, now) {
  if (g.defaultClock) {
    const word = g.defaultClock.replace(/\s+/g, '');
    const hour = /晚/.test(word) ? 20 : word.endsWith('下午') ? 14 : 9;
    return clockAt(now, word.startsWith('今') ? 0 : 1, hour);
  }

  const hour = countValue(g.hour);
  const minute = g.half ? 30 : g.quarter ? (g.quarter === '一刻' ? 15 : 45)
    : g.colonMinute !== undefined ? Number(g.colonMinute) : g.minute !== undefined ? countValue(g.minute) : 0;
  if (hour > 23 || minute > 59) return null;
  const period = g.compact || g.period;
  let adjustedHour = hour;
  if (EVENING.includes(period) && hour < 12) adjustedHour += 12;
  if (period === '中午' && hour >= 1 && hour <= 2) adjustedHour += 12;
  if (MORNING.includes(period) && hour === 12) adjustedHour = 0;
  // 没说上午下午的「3点」：一点到七点按下午算，没人会随手记一件凌晨三点的事。
  const bare = !period && g.colonMinute === undefined;
  if (bare && hour >= 1 && hour <= 7) adjustedHour = hour + 12;
  const day = g.compact || g.day;
  if (day) return clockAt(now, DAY_OFFSET[day], adjustedHour, minute);

  const today = clockAt(now, 0, adjustedHour, minute);
  if (today >= now) return today;
  if (bare && hour >= 8 && hour <= 12) {
    const later = clockAt(now, 0, hour + 12, minute);
    if (later >= now) return later;
  }
  return clockAt(now, 1, adjustedHour, minute);
}

// 只有「3点」两个字、没说哪天也没说上午下午的，可能是「3点意见」这种数量。
// 放在句首、句尾、前后有空格或标点，或者后面跟着「前」，才当成钟点。
function plainClockMakesSense(g, before, after) {
  if (g.compact || g.day || g.period || g.colonMinute !== undefined) return true;
  if (g.hour === '一' && !g.half && !g.quarter && g.minute === undefined && !g.oclock) return false;   // 「有一点」「快一点」
  return !before.trim() || EDGE.test(before.slice(-1)) || EDGE.test(after) || BEFORE.test(after);
}

export function parseTaskText(text, now = Date.now()) {
  const original = typeof text === 'string' ? text.trim() : '';
  for (const match of original.matchAll(TIME)) {
    const g = match.groups;
    const relative = g.halfHour || g.hours !== undefined || g.minutes !== undefined;
    const before = original.slice(0, match.index);
    let after = original.slice(match.index + match[0].length);
    let dueAt;
    if (relative) {
      const minutes = g.halfHour ? 30
        : g.hours !== undefined ? countValue(g.hours) * 60 + (g.extraHalf ? 30 : 0)
          : countValue(g.minutes);
      dueAt = now + minutes * MINUTE;
    } else {
      if (g.hour !== undefined && !plainClockMakesSense(g, before, after)) continue;
      dueAt = clockDueAt(g, now);
    }
    if (dueAt === null || !Number.isFinite(new Date(dueAt).getTime())) continue;
    // 时间写在开头的，去掉它只留要做的事；写在中间或末尾的，原话照留，免得读不通。
    if (before.trim()) return { text: original, dueAt };
    const remaining = (relative ? after : after.replace(BEFORE, '')).trim();
    return { text: remaining || original, dueAt };
  }
  return { text: original, dueAt: null };
}

const taskText = (text) => typeof text === 'string' ? [...text.trim()].slice(0, 200).join('').trimEnd() : '';
// 编号会写进页面的属性里，只认自己生成的那种格式。
const isId = (id) => typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const isNullableTime = (ms) => ms === null || Number.isFinite(ms);

function localDay(ms) {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n, i) => String(n).padStart(i === 0 ? 4 : 2, '0')).join('-');
}

function validStoredTask(task) {
  return task && isId(task.id) && taskText(task.text) === task.text && Boolean(task.text)
    && Number.isFinite(task.createdAt) && isNullableTime(task.doneAt)
    && typeof task.focus === 'boolean' && (!task.focus || task.doneAt === null)
    && isNullableTime(task.focusSince) && Number.isFinite(task.putDownAt)
    && isNullableTime(task.dueAt) && (task.every === null || TASK_INTERVALS.includes(task.every))
    && Number.isFinite(task.snoozeUntil)
    && (task.mutedDay === null || (typeof task.mutedDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(task.mutedDay)))
    && isNullableTime(task.lastRemindedAt) && isCount(task.ignored);
}

// 文件里有读不懂的内容（整个读不出、结构不对、个别条目坏）时，先另存一份原文件，
// 下一次写盘才不会把你记下的事盖掉。连备份都存不了，就只读不写。
function backup(file) {
  try {
    fs.copyFileSync(file, file + '.broken-' + Date.now());
    return true;
  } catch {
    return false;
  }
}

function load(file) {
  const empty = { version: 1, seq: 0, alert: null, tasks: [] };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return empty;
    return { ...empty, frozen: !backup(file) };
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) return { ...empty, frozen: !backup(file) };
  const seen = new Set();
  let focused = false;
  let skipped = false;
  const tasks = [];
  for (const task of data.tasks) {
    if (!validStoredTask(task) || seen.has(task.id)) { skipped = true; continue; }
    seen.add(task.id);
    if (task.focus && focused) tasks.push({ ...task, focus: false, focusSince: null });
    else tasks.push(task);
    focused = focused || task.focus;
  }
  const alert = data.alert && Number.isFinite(data.alert.at) && isCount(data.alert.seq)
    && Array.isArray(data.alert.ids) && data.alert.ids.every(isId) ? data.alert : null;
  const seq = Math.max(isCount(data.seq) ? data.seq : 0, alert ? alert.seq : 0);
  return { version: 1, seq, alert: alert && { ...alert, seq: alert.seq }, tasks, frozen: skipped && !backup(file) };
}

function inWindow(ms, { from, to }) {
  const date = new Date(ms);
  const minute = date.getHours() * 60 + date.getMinutes();
  if (from === to) return true;
  return from < to ? minute >= from && minute <= to : minute >= from || minute <= to;
}

function reminderAt(task, t, settings) {
  const { dueAt, lastRemindedAt } = task;
  // 提前三分钟合并过的到点提醒，到了原定时间也算已经提醒过。
  if (dueAt !== null && (lastRemindedAt === null || lastRemindedAt < dueAt - MERGE_MS)) return dueAt;
  // 「半小时后再说」：到时候提醒一次，之后再按间隔。
  if (task.snoozeUntil > (lastRemindedAt ?? 0)) return task.snoozeUntil;
  // 正在做的事只提醒写明的时间，不按间隔催。
  if (task.focus) return Infinity;

  const interval = task.every ?? settings.every;
  if (!interval) return Infinity;
  const base = Math.max(task.putDownAt, lastRemindedAt ?? 0, task.snoozeUntil);
  let candidate = Math.max(t, dueAt ?? t, base + interval * MINUTE);
  while (candidate <= t + MERGE_MS) {
    if (inWindow(candidate, settings)) return candidate;
    candidate = (Math.floor(candidate / MINUTE) + 1) * MINUTE;
  }
  return Infinity;
}

function taskView(task, today) {
  const { id, text, createdAt, focus, focusSince, putDownAt, dueAt, every, snoozeUntil, mutedDay, ignored, doneAt } = task;
  return {
    id, text, createdAt, focus, focusSince, putDownAt, dueAt, every, snoozeUntil,
    mutedToday: mutedDay === today, quiet: ignored >= MAX_IGNORED, doneAt,
  };
}

const copyAlert = (alert) => alert && { ...alert, ids: [...alert.ids] };
const putDown = (task, t) => task.focus
  ? { ...task, focus: false, putDownAt: t, focusSince: null, ignored: 0 }
  : task;

export function createTasks({
  now = Date.now,
  file = TASKS_FILE,
  prefs = () => readConfig().tasks,
  pausedUntil = () => readConfig().alerts.pausedUntil,
} = {}) {
  let data = load(file);
  let lastTick = -Infinity;

  function save(tasks, t, { seq = data.seq, alert = data.alert } = {}) {
    if (data.frozen) throw new Error('tasks.json 读不懂又备份不了，先不写入');
    const next = {
      version: 1, seq, alert,
      tasks: tasks.filter((task) => task.doneAt === null || t - task.doneAt <= KEEP_DONE_MS),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      replaceFile(temp, file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* keep the original write error */ }
      throw error;
    }
    data = next;
    return true;
  }

  const find = (id) => data.tasks.find((task) => task.id === id);
  function change(task, patch, t) {
    return save(data.tasks.map((entry) => entry === task ? { ...task, ...patch } : entry), t);
  }

  function add(text, { focus = false } = {}) {
    const t = now();
    const parsed = parseTaskText(text, t);
    const label = taskText(parsed.text);
    if (!label) return null;
    const task = {
      id: randomUUID(), text: label, createdAt: t, doneAt: null, focus: focus === true,
      focusSince: focus === true ? t : null, putDownAt: t, dueAt: parsed.dueAt,
      every: null, snoozeUntil: 0, mutedDay: null, lastRemindedAt: null, ignored: 0,
    };
    const tasks = task.focus ? data.tasks.map((entry) => putDown(entry, t)) : data.tasks;
    save([...tasks, task], t);
    return taskView(task, localDay(t));
  }

  function update(id, patch) {
    const task = find(id);
    if (!task) return false;
    const next = {};
    const text = taskText(patch.text);
    if (text) next.text = text;
    if (isNullableTime(patch.dueAt)) {
      if (patch.dueAt !== task.dueAt) Object.assign(next, { dueAt: patch.dueAt, lastRemindedAt: null, ignored: 0, snoozeUntil: 0 });
      // 定了时间就是要它到点提醒，今天的「不再提醒」一起解除（哪怕还是原来那个时间）；
      // 取消定时不解除，免得把放着的事又催起来。
      if (patch.dueAt !== null) next.mutedDay = null;
    }
    if (patch.every === null || TASK_INTERVALS.includes(patch.every)) next.every = patch.every;
    return change(task, next, now());
  }

  function focus(id) {
    const t = now();
    if (id === null || id === '') {
      return !data.tasks.some((task) => task.focus) || save(data.tasks.map((task) => putDown(task, t)), t);
    }
    const task = find(id);
    if (!task || task.doneAt !== null) return false;
    if (task.focus) return true;
    return save(data.tasks.map((entry) => entry === task
      ? { ...task, focus: true, focusSince: t, snoozeUntil: 0, mutedDay: null, ignored: 0 }
      : putDown(entry, t)), t);
  }

  function done(id) {
    const task = find(id);
    if (!task) return false;
    if (task.doneAt !== null) return true;
    const t = now();
    return change(task, { doneAt: t, focus: false, focusSince: null }, t);
  }

  function undo(id) {
    const task = find(id);
    const t = now();
    if (!task || task.doneAt === null || t - task.doneAt > UNDO_MS) return false;
    return change(task, { doneAt: null }, t);
  }

  function remove(id) {
    if (!find(id)) return false;
    return save(data.tasks.filter((task) => task.id !== id), now());
  }

  function changeMany(ids, patch, t) {
    const selected = new Set(ids);
    if ([...selected].some((id) => !find(id))) return false;
    return save(data.tasks.map((task) => selected.has(task.id) ? { ...task, ...patch, ignored: 0 } : task), t);
  }

  function snooze(ids, minutes) {
    const t = now();
    return changeMany(ids, { snoozeUntil: t + minutes * MINUTE }, t);
  }

  function muteToday(ids) {
    const t = now();
    return changeMany(ids, { mutedDay: localDay(t) }, t);
  }

  function touch(ids) {
    return changeMany(ids, {}, now());
  }

  function tick() {
    const t = now();
    if (t - lastTick < 5_000 && t >= lastTick) return null;
    lastTick = t;
    const settings = prefs();
    if (settings.on === false || pausedUntil() > t) return null;

    const today = localDay(t);
    const candidates = data.tasks.filter((task) => task.doneAt === null
      && task.snoozeUntil <= t && task.mutedDay !== today && task.ignored < MAX_IGNORED)
      .map((task) => ({ task, at: reminderAt(task, t, settings) }));
    if (!candidates.some(({ at }) => at <= t)) return null;

    const overdue = (task) => task.dueAt !== null && task.dueAt <= t;
    const ids = candidates.filter(({ at }) => at <= t + MERGE_MS).map(({ task }) => task)
      .sort((a, b) => Number(overdue(b)) - Number(overdue(a)) || a.putDownAt - b.putDownAt)
      .map((task) => task.id);
    const selected = new Set(ids);
    const alert = { seq: data.seq + 1, at: t, ids };
    save(data.tasks.map((task) => selected.has(task.id)
      ? { ...task, lastRemindedAt: t, ignored: task.ignored + 1 }
      : task), t, { seq: alert.seq, alert });
    return copyAlert(alert);
  }

  function view() {
    const t = now();
    const today = localDay(t);
    const { tasks, alert } = data;
    return {
      on: prefs().on,
      doneToday: tasks.filter((task) => task.doneAt !== null && localDay(task.doneAt) === today).length,
      quiet: tasks.filter((task) => task.doneAt === null && task.ignored >= MAX_IGNORED).length,
      alert: copyAlert(alert),
      tasks: tasks.filter((task) => task.doneAt === null || t - task.doneAt <= UNDO_MS)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((task) => taskView(task, today)),
    };
  }

  return { add, update, focus, done, remove, undo, snooze, muteToday, touch, tick, view };
}
