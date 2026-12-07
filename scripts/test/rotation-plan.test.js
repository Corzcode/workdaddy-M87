'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectRotationCandidate, compareAccounts } = require('../rotation-plan.js');

const NOW = Date.now();
const future = NOW + 7 * 86400000;

function account(uid, overrides) {
  return Object.assign({
    uid,
    nickname: '账号-' + uid,
    authValid: true,
    credits: 500,
    creditUnlimited: false,
    creditSegments: [{ remaining: 500, expiresAt: future }],
    tokenExpiresAt: future,
  }, overrides || {});
}

test('正常选择积分最高的账号', () => {
  const result = selectRotationCandidate([
    account('u1'),
    account('u2', { credits: 800 }),
    account('u3', { credits: 300 }),
  ], 'u1', { now: NOW });
  assert.equal(result.reason, 'selected');
  assert.equal(result.candidate.uid, 'u2');
  assert.equal(result.candidate.credits, 800);
  assert.equal(result.candidate.unlimited, false);
  assert.equal(result.candidate.expiresAt, future);
});

test('严格大于 100：积分正好 100 不选，101 可选', () => {
  const exactly = selectRotationCandidate([
    account('u1'),
    account('u2', { credits: 100 }),
  ], 'u1', { now: NOW });
  assert.equal(exactly.candidate, null);
  assert.equal(exactly.reason, 'no-eligible-account');

  const above = selectRotationCandidate([
    account('u1'),
    account('u2', { credits: 101 }),
  ], 'u1', { now: NOW });
  assert.equal(above.candidate.uid, 'u2');
});

test('排除当前账号、认证无效与身份过期账号', () => {
  const result = selectRotationCandidate([
    account('current', { credits: 9000 }),
    account('bad-auth', { credits: 9000, authValid: false }),
    account('expired-token', { credits: 9000, tokenExpiresAt: NOW - 1000 }),
    account('expired-flag', { credits: 9000, creditExpired: true }),
    account('expired-flag2', { credits: 9000, expired: true }),
    account('valid', { credits: 300 }),
  ], 'current', { now: NOW });
  assert.equal(result.candidate.uid, 'valid');
});

test('所有账号都不超过 100 时无候选', () => {
  const result = selectRotationCandidate([
    account('u1'),
    account('u2', { credits: 100 }),
    account('u3', { credits: 0 }),
    account('u4', { credits: null }),
  ], 'u1', { now: NOW });
  assert.equal(result.candidate, null);
  assert.equal(result.reason, 'no-eligible-account');
});

test('无限额度账号优先，即使积分为空或低于阈值', () => {
  const result = selectRotationCandidate([
    account('u1'),
    account('finite', { credits: 5000 }),
    account('unlimited', { credits: null, creditUnlimited: true, creditSegments: [] }),
  ], 'u1', { now: NOW });
  assert.equal(result.candidate.uid, 'unlimited');
  assert.equal(result.candidate.unlimited, true);
  assert.equal(result.candidate.credits, null);
  assert.equal(result.candidate.expiresAt, null);
});

test('积分相同时按最近积分到期时间升序', () => {
  const early = NOW + 86400000;
  const late = NOW + 30 * 86400000;
  const result = selectRotationCandidate([
    account('u1'),
    account('late', { credits: 600, creditSegments: [{ remaining: 600, expiresAt: late }] }),
    account('early', { credits: 600, creditSegments: [{ remaining: 600, expiresAt: early }] }),
    account('never', { credits: 600, creditSegments: [{ remaining: 600, expiresAt: null }] }),
  ], 'u1', { now: NOW });
  assert.equal(result.candidate.uid, 'early');
  assert.equal(result.candidate.expiresAt, early);
});

test('积分与到期时间相同时按 uid 升序稳定排序', () => {
  const result = selectRotationCandidate([
    account('u1'),
    account('b-account', { credits: 600 }),
    account('a-account', { credits: 600 }),
  ], 'u1', { now: NOW });
  assert.equal(result.candidate.uid, 'a-account');
  assert.ok(compareAccounts(account('a-account', { credits: 600 }), account('b-account', { credits: 600 }), NOW) < 0);
  assert.ok(compareAccounts(account('b-account', { credits: 600 }), account('a-account', { credits: 600 }), NOW) > 0);
  assert.equal(compareAccounts(account('same'), account('same'), NOW), 0);
});

test('空账号列表返回 no-accounts', () => {
  const result = selectRotationCandidate([], 'u1', { now: NOW });
  assert.equal(result.candidate, null);
  assert.equal(result.reason, 'no-accounts');
});
