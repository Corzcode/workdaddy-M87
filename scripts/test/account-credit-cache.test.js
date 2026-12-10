'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAccountCreditCache, CREDITS_STALE_MS } = require('../account-credit-cache.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-credit-cache-'));
}

function writeCache(dir, data) {
  fs.writeFileSync(path.join(dir, 'account-credit-cache.json'), JSON.stringify(data), 'utf8');
}

test('积分缓存写入毫秒时间戳且未过期', () => {
  const dir = tempDir();
  try {
    const cache = createAccountCreditCache(dir);
    cache.set('user_a', {
      credits: 128,
      unlimited: false,
      segments: [{ remaining: 100, total: 200, expiresAt: Date.now() + 86400000 }],
    });
    const value = cache.get('user_a');
    assert.equal(value.credits, 128);
    assert.equal(typeof value.creditsFetchedAt, 'number');
    assert.ok(Math.abs(Date.now() - value.creditsFetchedAt) < 5000);
    assert.equal(value.creditsStale, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('超过 12 小时的缓存标记为过期', () => {
  const dir = tempDir();
  try {
    const fetchedAt = Date.now() - CREDITS_STALE_MS - 1000;
    writeCache(dir, { user_a: { credits: 9, creditUnlimited: false, creditSegments: [], fetchedAt } });
    const value = createAccountCreditCache(dir).get('user_a');
    assert.equal(value.credits, 9);
    assert.equal(value.creditsFetchedAt, fetchedAt);
    assert.equal(value.creditsStale, true);

    const freshAt = Date.now() - CREDITS_STALE_MS + 60000;
    writeCache(dir, { user_a: { credits: 9, creditUnlimited: false, creditSegments: [], fetchedAt: freshAt } });
    assert.equal(createAccountCreditCache(dir).get('user_a').creditsStale, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧缓存缺少时间戳视为过期且不崩溃', () => {
  const dir = tempDir();
  try {
    writeCache(dir, { legacy: { credits: 7, creditUnlimited: false, creditSegments: [] } });
    const value = createAccountCreditCache(dir).get('legacy');
    assert.equal(value.credits, 7);
    assert.equal(value.creditsFetchedAt, null);
    assert.equal(value.creditsStale, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
