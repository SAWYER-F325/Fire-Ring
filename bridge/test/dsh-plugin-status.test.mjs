// DeepSeek Harness 0.3 把对话状态拆成了单独的服务，没声明就从 uiSession 上读会直接报错；
// 更早的版本只有 uiSession。插件在两种版本里都要能把「在跑」「等你」报给 Fire Ring。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../integrations/deepseek-harness/client.js', import.meta.url), 'utf8');
let subscriptions = 0;
const store = {
  getSnapshot: () => new Map([['session-a', { running: true }], ['session-b', { pendingInteraction: {} }]]),
  subscribe: () => { subscriptions += 1; return () => {}; },
};
const older = { uiSession: { sessionStatus: store } };
const newer = {
  'uiSession.sessionStatus': store,
  uiSession: { get sessionStatus() { throw new Error('cannot get property "uiSession.sessionStatus" without inject'); } },
};

for (const [name, services] of [['0.2', older], ['0.3', newer]]) {
  test('DeepSeek Harness ' + name + '：插件报得出在跑和等你', async () => {
    const sent = [];
    const ticks = [];
    const heard = {};
    let load = null;
    let online = true;
    vm.runInNewContext(source, {
      window: {
        __ModuleLoader__: { load: (module) => { load = module.factory; } },
        addEventListener: (name, run) => { heard[name] = run; },
      },
      AbortController, setTimeout, clearTimeout,
      fetch: async (url, options) => {
        if (!online) throw new Error('offline');
        if (url.endsWith('/dsh-live')) sent.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({}) };
      },
      setInterval: (run) => { ticks.push(run); return ticks.length; },
      clearInterval: () => {},
    });
    subscriptions = 0;
    // DeepSeek Harness 每次给出的都是新包的一层，拿来比「是不是同一个」永远不是
    const wrapped = (value) => (value === store ? new Proxy(value, {}) : value);
    load(() => ({ createElement: () => null })).apply({
      get: (service) => (service === 'uiSession' && name === '0.2' ? { sessionStatus: wrapped(store) } : wrapped(services[service])),
      effect: () => {},
      slots: { inject: () => {}, register: () => {} },
    });
    for (const tick of ticks) await tick();
    const status = { v: 2, running: ['a'], pending: ['b'] };
    assert.deepEqual(sent, [status]);
    // 睡眠时断开过：回到窗口就补报一次，不等下一轮
    online = false;
    await heard.focus();
    online = true;
    await new Promise((resolve) => setTimeout(resolve, 0));
    await heard.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(sent, [status, status]);
    assert.equal(subscriptions, 1, '状态只订一次');
  });
}
