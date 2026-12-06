'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hashWorkerTimeoutMs, hashWorkerLimit } = require('../session-sync.js');

const MB = 1024 * 1024;
const FIVE_MINUTES = 5 * 60 * 1000;

test('默认超时为 30 秒', () => {
  assert.equal(hashWorkerTimeoutMs(0), 30 * 1000);
  assert.equal(hashWorkerTimeoutMs(undefined), 30 * 1000);
  assert.equal(hashWorkerTimeoutMs(-1), 30 * 1000);
  assert.equal(hashWorkerTimeoutMs(NaN), 30 * 1000);
  assert.equal(hashWorkerTimeoutMs(1), 31 * 1000); // 任何正数按 1MB 向上取整
});

test('每 1MB 增加 1 秒', () => {
  assert.equal(hashWorkerTimeoutMs(MB), 31 * 1000);
  assert.equal(hashWorkerTimeoutMs(MB * 10), 40 * 1000);
  assert.equal(hashWorkerTimeoutMs(MB + 1), 32 * 1000); // 向上取整
});

test('超时上限为 5 分钟', () => {
  assert.equal(hashWorkerTimeoutMs(MB * 1000), FIVE_MINUTES);
  assert.equal(hashWorkerTimeoutMs(Number.MAX_SAFE_INTEGER), FIVE_MINUTES);
});

test('WORKDADDY_HASH_WORKERS 默认 1，取值被限制在 1-2', () => {
  const original = process.env.WORKDADDY_HASH_WORKERS;
  try {
    delete process.env.WORKDADDY_HASH_WORKERS;
    assert.equal(hashWorkerLimit(), 1);

    process.env.WORKDADDY_HASH_WORKERS = '0';
    assert.equal(hashWorkerLimit(), 1);

    process.env.WORKDADDY_HASH_WORKERS = '5';
    assert.equal(hashWorkerLimit(), 2);

    process.env.WORKDADDY_HASH_WORKERS = 'abc';
    assert.equal(hashWorkerLimit(), 1);
  } finally {
    if (original === undefined) delete process.env.WORKDADDY_HASH_WORKERS;
    else process.env.WORKDADDY_HASH_WORKERS = original;
  }
});
