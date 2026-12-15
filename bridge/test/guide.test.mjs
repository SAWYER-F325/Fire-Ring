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
