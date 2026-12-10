'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCreditUsageStore } = require('../credit-usage-store.js');
const { classifyCheckinResult } = require('../checkin-result.js');
const { checkinDisplayValue } = require('../lib.js');

function temporaryStore(t, profileId = 'workbuddy-cn') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-checkin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId }) };
}

function checkedResult({ httpOk = true, code = 0, message = 'ok' } = {}) {
  return classifyCheckinResult({ httpOk, code, message });
}

async function persistOutcome(store, outcome, { uid = 'account-a', date = '2026-12-08', checkedAt = 1796700000000 } = {}) {
  const result = checkedResult(outcome);
  if (!result.ok) return result;
  await store.saveDailyCheckin({
    uid, date, checkedAt, code: result.code, message: result.message,
    result: { ok: result.ok, code: result.code, message: result.message, httpOk: outcome.httpOk !== false },
  });
  return result;
}

test('限流记录：后到的空 reset_at 不覆盖解封时间，observed_at 只前进', async t => {
  const { store } = temporaryStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const base = {
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    source: 'ide-log', reasonCode: 6004,
  };
  await store.saveModelRateLimit({ ...base, resetAt: now + 3600 * 1000, observedAt: now - 60 * 1000 });
  // qua.end 行先出现、stream loop 行后补 reset_at；反过来时不能把已知解封时间抹掉。
  await store.saveModelRateLimit({ ...base, resetAt: null, observedAt: now });
  let limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].resetAt, now + 3600 * 1000, '空 reset_at 不得覆盖已有非空值');
  assert.equal(limits['account-a'][0].observedAt, now, 'observed_at 取较大值');

  // 迟到的旧日志不能把观察时间改早，也不能覆盖解封时间。
  await store.saveModelRateLimit({ ...base, resetAt: null, observedAt: now - 10 * 60 * 1000 });
  limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].observedAt, now);
  assert.equal(limits['account-a'][0].resetAt, now + 3600 * 1000);

  // 新的非空 reset_at 仍应更新。
  await store.saveModelRateLimit({ ...base, resetAt: now + 7200 * 1000, observedAt: now + 1 });
  limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].resetAt, now + 7200 * 1000);

  // 乱序迟到的旧事件即使带非空 reset_at，也不能把解封时间改早。
  await store.saveModelRateLimit({ ...base, resetAt: now + 1800 * 1000, observedAt: now - 5 * 60 * 1000 });
  limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].resetAt, now + 7200 * 1000, '旧事件的 reset_at 不得覆盖较新值');
  assert.equal(limits['account-a'][0].observedAt, now + 1, 'observed_at 仍只前进');
});

test('限流记录：官方成功用量晚于观察时间后自动失效', async t => {
  const { store } = temporaryStore(t);
  const at = Date.UTC(2026, 11, 10, 7, 13, 34);
  const later = at + 20 * 60 * 1000;
  await store.saveModelRateLimit({
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    resetAt: at + 20 * 3600 * 1000, observedAt: at, source: 'renderer-error', reasonCode: 6004,
  });
  // 限流之前就有过成功请求：不能据此解除，否则真实的限流会被自己抹掉。
  await store.saveSuccessfulSync({
    uid: 'account-a',
    records: [{ requestId: 'req-before', requestTime: at - 60 * 1000, usageDate: '2026-12-10', credit: 1, model: 'deepseek-v4.1-flash' }],
    anchorRequestId: 'req-before', syncedAt: at,
  });
  let limits = await store.listModelRateLimits(['account-a'], at + 60 * 1000);
  assert.equal((limits['account-a'] || []).length, 1, '早于观察时间的成功请求不算解除');

  // 别的账号在限流之后跑通同一个模型，不能解除本账号的记录。
  await store.saveSuccessfulSync({
    uid: 'account-b',
    records: [{ requestId: 'req-other', requestTime: later, usageDate: '2026-12-10', credit: 3, model: 'deepseek-v4.1-flash' }],
    anchorRequestId: 'req-other', syncedAt: later,
  });
  limits = await store.listModelRateLimits(['account-a'], later + 60 * 1000);
  assert.equal((limits['account-a'] || []).length, 1, '跨账号的成功用量不得解除本账号限流');

  // 本账号在观察时间之后真的成功用到了这个模型：说明这条 429 已不成立。
  await store.saveSuccessfulSync({
    uid: 'account-a',
    records: [{ requestId: 'req-after', requestTime: later, usageDate: '2026-12-10', credit: 2, model: 'deepseek-v4.1-flash' }],
    anchorRequestId: 'req-after', syncedAt: later,
  });
  limits = await store.listModelRateLimits(['account-a'], later + 60 * 1000);
  assert.deepEqual(limits['account-a'] || [], [], '成功用量晚于观察时间即解除');
});

test('限流记录：成功回执只解除不晚于回执时间的记录', async t => {
  const { store } = temporaryStore(t);
  const at = Date.UTC(2026, 11, 10, 7, 13, 34);
  const limit = {
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    resetAt: at + 3600 * 1000, observedAt: at, source: 'renderer-error', reasonCode: 6004,
  };
  await store.saveModelRateLimit(limit);
  // 回执早于限流观察时间：不能把之后才出现的 429 一起抹掉。
  assert.equal(await store.clearModelRateLimit({ uid: 'account-a', modelId: 'deepseek-v4.1-flash', clearedAt: at - 1 }), 0);
  let limits = await store.listModelRateLimits(['account-a'], at + 1000);
  assert.equal((limits['account-a'] || []).length, 1);

  assert.equal(await store.clearModelRateLimit({ uid: 'account-a', modelId: 'deepseek-v4.1-flash', clearedAt: at + 1000 }), 1);
  limits = await store.listModelRateLimits(['account-a'], at + 1000);
  assert.deepEqual(limits['account-a'] || [], []);
});

test('官方成功与已签到响应落库后可读，字段与响应一致', async t => {
  const { store } = temporaryStore(t);
  await persistOutcome(store, { code: 10001, message: '今日已签到' });
  const record = await store.getDailyCheckin('account-a', '2026-12-08');
  assert.equal(record.ok, true);
  assert.equal(record.already, true);
  assert.equal(record.code, 10001);
  assert.equal(record.message, '今日已签到');
  assert.equal(record.verified, true);
  assert.deepEqual(await store.listDailyCheckins(['account-a'], '2026-12-08'), { 'account-a': record });
});

test('HTTP 失败、业务失败、无效活动和空 200 均不写成功记录', async t => {
  const { root, store } = temporaryStore(t);
  for (const outcome of [
    { httpOk: false, code: 0, message: 'ok' },
    { code: 500, message: 'ok' },
    { code: 10001, message: '活动已结束，已签到' },
    { code: null, message: '' },
    { code: null, message: 'ok' },
  ]) {
    const result = await persistOutcome(store, outcome);
    assert.equal(result.ok, false);
  }
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-08'), null);
  assert.deepEqual(await store.listDailyCheckins(['account-a'], '2026-12-08'), {});
  assert.equal(fs.existsSync(path.join(root, 'usage.db')), true, '初始化后允许空数据库，但不得有签到行');
});

test('存储层拒绝绕过成功判定的写入，包括伪造 verified 字段', async t => {
  const { store } = temporaryStore(t);
  await assert.rejects(store.saveDailyCheckin({
    uid: 'account-a', date: '2026-12-08', checkedAt: 1000, code: 500, message: 'ok', verified: true,
  }), /签到响应未确认成功/);
  await assert.rejects(store.saveDailyCheckin({
    uid: 'account-a', date: '2026-12-08', checkedAt: 1000, code: 0, message: 'ok', httpOk: false,
  }), /签到响应未确认成功/);
  await assert.rejects(store.saveDailyCheckin({
    uid: 'account-a', date: '2026-12-08', checkedAt: 1000, code: 0, message: 'ok', httpOk: true, result: {},
  }), /签到请求结果无效/);
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-08'), null);
});

test('跨天只读取当日记录，日期校验拒绝不存在的日历日', async t => {
  const { store } = temporaryStore(t);
  await persistOutcome(store, { code: 0 }, { date: '2026-12-08', checkedAt: 1000 });
  await persistOutcome(store, { code: 10001, message: '已签到' }, { date: '2026-12-09', checkedAt: 2000 });
  assert.equal((await store.getDailyCheckin('account-a', '2026-12-08')).code, 0);
  assert.equal((await store.getDailyCheckin('account-a', '2026-12-09')).already, true);
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-10'), null);
  assert.deepEqual(await store.listDailyCheckins(['account-a'], '2026-12-10'), {});
  await assert.rejects(store.getDailyCheckin('account-a', '2026-02-30'), /用量日期无效/);
});

test('账号与 profile 双重隔离，缓存别名查询不制造跨账号假阳性', async t => {
  const first = temporaryStore(t, 'workbuddy-cn');
  const second = temporaryStore(t, 'workbuddy-ai');
  await persistOutcome(first.store, { code: 0 }, { uid: 'account-a' });
  await persistOutcome(second.store, { code: 0 }, { uid: 'account-b' });
  assert.ok(await first.store.getDailyCheckin('account-a', '2026-12-08'));
  assert.ok(await second.store.getDailyCheckin('account-b', '2026-12-08'));
  assert.equal(await first.store.getDailyCheckin('account-b', '2026-12-08'), null);
  assert.equal(await second.store.getDailyCheckin('account-a', '2026-12-08'), null);
  assert.deepEqual(await first.store.listDailyCheckins(['account-a', 'account-b'], '2026-12-08'), {
    'account-a': await first.store.getDailyCheckin('account-a', '2026-12-08'),
  });
});

test('重启 SQLite 存储后记录仍在，跨天不再算作当天已签到', async t => {
  const { root, store } = temporaryStore(t);
  await persistOutcome(store, { code: 10001, message: '今日已领取' });
  const reopened = createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId: 'workbuddy-cn' });
  const record = await reopened.getDailyCheckin('account-a', '2026-12-08');
  assert.equal(record.ok, true);
  assert.equal(record.already, true);

  // 直接调用生产侧的展示判定，而不是在测试里把三元逻辑重写一遍。
  const today = checkinDisplayValue(record, '2026-12-08');
  assert.equal(today.ok, true);
  assert.equal(today.already, true);
  // 跨天：同一条记录不能继续显示「今天已领取」，按日期查询也必须落空。
  assert.equal(checkinDisplayValue(record, '2026-12-09'), null);
  assert.equal(await reopened.getDailyCheckin('account-a', '2026-12-09'), null);
  // 未成功、已停用的记录同样不进入展示值。
  assert.equal(checkinDisplayValue(Object.assign({}, record, { ok: false }), '2026-12-08'), null);
  assert.equal(checkinDisplayValue(Object.assign({}, record, { inactive: true }), '2026-12-08'), null);
});
