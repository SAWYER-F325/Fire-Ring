import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-deepseek-'));
process.env.FIRE_RING_DATA_DIR = dir;
const { balancesFrom, lastBalance, validKeyShape } = await import('../src/deepseek-balance.mjs');
const { readQuota } = await import('../src/quota.mjs');
const { writeConfig } = await import('../src/config.mjs');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("DeepSeek's balance answer becomes numbers per currency", () => {
  const body = {
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }],
  };
  assert.deepEqual(balancesFrom(body), [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }]);
  assert.deepEqual(balancesFrom({}), []);
  assert.deepEqual(balancesFrom({ balance_infos: [{ currency: 'USD', total_balance: 'x' }] }), []);
});

test('only API keys of the expected shape are accepted', () => {
  assert.ok(validKeyShape('sk-' + 'a1B2'.repeat(8)));
  assert.ok(!validKeyShape('sk-short'));
  assert.ok(!validKeyShape('pk-' + 'a'.repeat(32)));
  assert.ok(!validKeyShape('sk-' + 'a'.repeat(20) + ' rm -rf'));
  assert.ok(!validKeyShape(undefined));
});

test('the balance appears only for a connected DeepSeek with its switch on', () => {
  writeConfig({ proxy: { mode: 'off' }, providers: { dsh: false }, quota: { dsh: true } });   // offline: the real key is not read, nothing is asked
  assert.ok(!readQuota().some((q) => q.id === 'dsh'));
  writeConfig({ providers: { dsh: true }, quota: { dsh: false } });
  assert.ok(!readQuota().some((q) => q.id === 'dsh'));
  writeConfig({ quota: { dsh: true } });
  const q = readQuota().find((x) => x.id === 'dsh');
  assert.equal(q.kind, 'balance');
  assert.equal(lastBalance().state, 'offline');
});

// Showing the balance asks DeepSeek for it, with the key in this computer's keychain.
test('no test reads the real key or goes online for the balance', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const name of fs.readdirSync(here).filter((file) => file.endsWith('.test.mjs'))) {
    const text = fs.readFileSync(path.join(here, name), 'utf8');
    if (/quota: \{[^}]*dsh: true/.test(text)) assert.match(text, /mode: 'off'/, name + ' 打开了余额显示，会拿真实的密钥去联网查：配置里加上 proxy: { mode: \'off\' }');
  }
});

test('spending counts drops between readings and ignores top-ups', async () => {
  const { spendingFrom } = await import('../src/deepseek-balance.mjs');
  const now = new Date(2026, 10, 18, 15, 0).getTime();
  const h = (hoursAgo, total) => ({ at: now - hoursAgo * 3600_000, total, currency: 'CNY' });
  const s = spendingFrom([h(50, 100), h(30, 90), h(10, 85), h(5, 120), h(1, 118.5)], now);
  assert.equal(s.currency, 'CNY');
  assert.equal(s.today, 6.5);            // a drop counts on the day of the later reading: 5 (seen at 05:00) + 1.5; the 35 top-up is not spending
  assert.equal(s.week, 16.5);            // 10 + 5 + 1.5; the top-up is not spending
  assert.deepEqual(s.day.map((p) => p.total), [85, 120, 118.5]);
  assert.deepEqual(spendingFrom([], now).day, []);
});

// 钥匙串拒绝删除时，Key 还在：不能说删掉了，也不能把花费记录清掉。
test('a key the keychain refuses to delete keeps its balance history, and says so', async () => {
  const { deleteKey } = await import('../src/deepseek-balance.mjs');
  const before = fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
  assert.equal(await deleteKey(async () => 51), false, '退出码不是 0 或 44 就是没删掉');
  assert.deepEqual(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]), before, '没删掉时不要动存下来的余额记录');
  assert.equal(await deleteKey(async () => 44), true, '钥匙串里本来就没有，算删掉了');
  assert.equal(await deleteKey(async () => 0), true);
});
