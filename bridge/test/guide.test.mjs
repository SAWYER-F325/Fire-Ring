import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PROVIDER_IDS, normalizeAlerts, normalizeTaskPrefs } from '../src/config.mjs';

const read = (f) => fs.readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
const page = read('app/settings.html');
const guide = page.slice(page.indexOf('id="pane-guide"'), page.indexOf('<!-- 关于 -->'));

test('第一次打开先到「使用教程」，教程里的按钮都有地方可去', () => {
  assert.match(read('app/main.swift'), /!PreferencesWindow\.onboarded[\s\S]{0,300}show\(section: "guide"\)/);
  assert.ok(page.includes('data-pane="guide"'));
  for (const [, pane] of guide.matchAll(/data-go="(\w+)"/g)) assert.ok(page.includes('id="pane-' + pane + '"'), pane);
  assert.equal(guide.match(/data-step=/g).length, guide.match(/class="step"/g).length);
  assert.match(read('app/Preferences.swift'), /case "openPanel":/);
});

test('教程讲到刘海上的每一种状态，每个工具都有图标', () => {
  const groups = [...read('app/index.html').matchAll(/\['(等你|完成|在跑|待续)', \w+\]/g)].map((m) => m[1]);
  assert.equal(new Set(groups).size, 4);
  const notch = guide.slice(0, guide.indexOf('</h3>'));
  for (const name of groups) assert.ok(notch.includes('</svg>' + name + '<span>'), name);
  for (const id of PROVIDER_IDS) assert.ok(fs.existsSync(new URL('../../app/logos/' + id + '.png', import.meta.url)), id);
});

test('教程里写的默认值和实际一样：改了默认值，这页也要改', () => {
  const alerts = normalizeAlerts();
  assert.ok(guide.includes('默认 ' + alerts.remind + ' 分钟后再提醒'));
  assert.ok(guide.includes('默认每 ' + normalizeTaskPrefs().every + ' 分钟催一次'));
  assert.deepEqual([alerts.notify.wait, alerts.notify.done], [true, false]);
  assert.ok(guide.includes('等你时默认还会发系统通知'));
});

test('哪些工具有「待续」，代码和每一处说明写的都一样', () => {
  const src = (f) => read('bridge/src/' + f);
  const able = [['Claude Code', 'providers.mjs', /isApiErrorMessage[\s\S]{0,600}s\.stop = \{/], ['Codex', 'providers.mjs', /isUsageLimit\(error\) \? 'limit'/],
    ['Antigravity', 'provider-antigravity.mjs', /stop = \{ at, reason/], ['Grok Build', 'provider-cursor.mjs', /\bstop = \{|\bstop: \{/], ['Grok', 'provider-grok.mjs', /\bstop = \{|\bstop: \{/]];
  const root = new URL('../../', import.meta.url);
  const rows = [guide.match(/会放进「待续」（(.*?)）/)[1]];
  // 开源版里 README 在最外层，本机在 open-source/
  for (const [cn, f] of [[/^\| 待续 .*$/m, 'README.md'], [/^\| 待续 .*$/m, 'open-source/README.md'], [/^\| On hold .*$/m, 'open-source/README.en.md'], [/^\| On hold .*$/m, 'README.en.md']]) {
    if (fs.existsSync(new URL(f, root))) rows.push(read(f).match(cn)[0]);
  }
  assert.ok(rows.length >= 3);
  assert.ok(guide.includes('默认先问你；勾了「以后不再问」就直接填'));
  const names = (row, name) => (name === 'Grok' ? row.replaceAll('Grok Build', '') : row).includes(name);
  for (const [name, file, mark] of able) for (const row of rows) assert.equal(names(row, name), mark.test(src(file)), name + '：' + row);
});
