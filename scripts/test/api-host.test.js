'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAllowedApiHost } = require('../api-host.js');

test('缺失 Host 视为本地调用，放行', () => {
  assert.equal(isAllowedApiHost(undefined), true);
  assert.equal(isAllowedApiHost(null), true);
  assert.equal(isAllowedApiHost(''), true);
  assert.equal(isAllowedApiHost('   '), true);
});

test('loopback 主机（可带端口）放行', () => {
  assert.equal(isAllowedApiHost('127.0.0.1:47832'), true);
  assert.equal(isAllowedApiHost('127.0.0.1'), true);
  assert.equal(isAllowedApiHost('localhost:47832'), true);
  assert.equal(isAllowedApiHost('localhost'), true);
  assert.equal(isAllowedApiHost('[::1]:47832'), true);
  assert.equal(isAllowedApiHost('[::1]'), true);
  assert.equal(isAllowedApiHost('::1'), true);
});

test('非 loopback Host 拒绝（防 DNS rebinding）', () => {
  assert.equal(isAllowedApiHost('evil.com'), false);
  assert.equal(isAllowedApiHost('evil.com:47832'), false);
  assert.equal(isAllowedApiHost('10.0.0.1'), false);
  assert.equal(isAllowedApiHost('10.0.0.1:47832'), false);
  assert.equal(isAllowedApiHost('bad host'), false);
});
