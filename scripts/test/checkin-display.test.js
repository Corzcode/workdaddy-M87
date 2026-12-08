'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { checkinDisplayValue } = require('../lib.js');

test('卡片只展示当日已确认签到，未签到、失败与跨天记录不显示', () => {
  const checked = { date: '2026-12-08', ok: true, already: true, code: 10001, message: '今日已签到' };
  assert.deepEqual(checkinDisplayValue(checked, '2026-12-08'), {
    ok: true, already: true, code: 10001, message: '今日已签到',
  });
  assert.equal(checkinDisplayValue(null, '2026-12-08'), null);
  assert.equal(checkinDisplayValue({ ...checked, ok: false }, '2026-12-08'), null);
  assert.equal(checkinDisplayValue(checked, '2026-12-09'), null);
  assert.equal(checkinDisplayValue({ ...checked, date: undefined }, '2026-12-08'), null);
});

test('未带日期的旧缓存记录不能直接显示为今日已签到', () => {
  assert.equal(checkinDisplayValue({ ok: true, code: 0, message: 'ok' }, '2026-12-08'), null);
  assert.equal(checkinDisplayValue({ ok: true, inactive: true, date: '2026-12-08' }, '2026-12-08'), null);
});
