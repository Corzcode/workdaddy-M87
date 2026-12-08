'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { executeTask, validateTask } = require('../automation.js');

function checkinTask(step = {}) {
  return validateTask({
    schemaVersion: 3,
    id: 'checkin-test',
    name: '签到测试',
    enabled: true,
    trigger: { type: 'manual' },
    steps: [{ op: 'account.checkin', ...step }],
    onSuccess: [],
    onFailure: [],
  });
}

test('account.checkin 完整传递官方已签到结果与 saveAs，不伪造 skipped', async () => {
  const result = { uid: 'account-a', ok: true, already: true, code: 10001, message: '今日已签到', verified: true };
  const run = await executeTask(checkinTask({ saveAs: 'checkin' }), {
    currentAccount: async () => ({ uid: 'account-a', rawUid: 'official-a' }),
    accountCheckin: async account => {
      assert.equal(account.uid, 'account-a');
      return result;
    },
  });
  assert.equal(run.ok, true);
  assert.deepEqual(run.result, result);
  assert.deepEqual(run.context.vars.checkin, result);
});

test('失败结果原样返回，不转换成成功或抛出假成功', async () => {
  const failure = { uid: 'account-a', ok: false, code: 500, message: 'HTTP 500', verified: false };
  const run = await executeTask(checkinTask(), {
    currentAccount: async () => ({ uid: 'account-a' }),
    accountCheckin: async () => failure,
  });
  assert.equal(run.ok, true);
  assert.deepEqual(run.result, failure);
});

test('循环签到保留账号上下文，跨账号结果不覆盖', async () => {
  const seen = [];
  const run = await executeTask(validateTask({
    schemaVersion: 3,
    id: 'checkin-loop-test',
    name: '循环签到测试',
    enabled: true,
    trigger: { type: 'manual' },
    steps: [{
      op: 'account.forEach', accounts: 'all', switch: false,
      steps: [{ op: 'account.checkin', saveAs: 'checkin' }],
    }],
    onSuccess: [],
    onFailure: [],
  }), {
    listAccounts: async () => [{ uid: 'account-a' }, { uid: 'account-b' }],
    accountCheckin: async account => {
      seen.push(account.uid);
      return { uid: account.uid, ok: true, code: 0, message: 'ok', verified: true };
    },
  });
  assert.equal(run.ok, true);
  assert.deepEqual(seen, ['account-a', 'account-b']);
  assert.deepEqual(run.result.results.map(item => item.uid), ['account-a', 'account-b']);
  assert.equal(run.context.vars.account, undefined);
});
