'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeSearchRequest, parseBoundary } = require('../search-request.js');

test('空参数返回默认值', () => {
  const result = normalizeSearchRequest(new URLSearchParams());
  assert.equal(result.ok, true);
  assert.deepEqual(result.params, {
    q: '',
    account: '',
    workspace: '',
    from: null,
    to: null,
    limit: 20,
    offset: 0,
  });
});

test('q 超过 200 字符返回错误，200 字符通过', () => {
  const tooLong = normalizeSearchRequest({ q: 'a'.repeat(201) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error, '搜索关键词过长');

  const exactly = normalizeSearchRequest({ q: 'a'.repeat(200) });
  assert.equal(exactly.ok, true);
  assert.equal(exactly.params.q.length, 200);
});

test('account 与 workspace 超长返回错误', () => {
  const badAccount = normalizeSearchRequest({ account: 'a'.repeat(201) });
  assert.equal(badAccount.ok, false);
  assert.equal(badAccount.error, '账号参数无效');

  const badWorkspace = normalizeSearchRequest({ workspace: 'a'.repeat(1025) });
  assert.equal(badWorkspace.ok, false);
  assert.equal(badWorkspace.error, '工作区参数无效');
});

test('limit 裁剪到 1..50，非法值回退默认', () => {
  assert.equal(normalizeSearchRequest({ limit: '999' }).params.limit, 50);
  assert.equal(normalizeSearchRequest({ limit: '0' }).params.limit, 1);
  assert.equal(normalizeSearchRequest({ limit: 'abc' }).params.limit, 20);
});

test('offset 裁剪到 0..10000，非法值回退 0', () => {
  assert.equal(normalizeSearchRequest({ offset: '-1' }).params.offset, 0);
  assert.equal(normalizeSearchRequest({ offset: '99999' }).params.offset, 10000);
  assert.equal(normalizeSearchRequest({ offset: 'abc' }).params.offset, 0);
});

test('from/to 支持 ISO 日期与秒级时间戳', () => {
  const iso = normalizeSearchRequest({ from: '2026-01-02T03:04:05Z' });
  assert.equal(iso.ok, true);
  assert.equal(iso.params.from, Date.parse('2026-01-02T03:04:05Z'));

  const seconds = normalizeSearchRequest({ to: '1700000000' });
  assert.equal(seconds.ok, true);
  assert.equal(seconds.params.to, 1700000000000);
});

test('无效时间参数返回错误', () => {
  const result = normalizeSearchRequest({ from: 'not-a-date' });
  assert.equal(result.ok, false);
  assert.equal(result.error, '时间范围参数无效');
});

test('from 晚于 to 返回错误', () => {
  const result = normalizeSearchRequest({ from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' });
  assert.equal(result.ok, false);
  assert.equal(result.error, '时间范围参数无效');
});

test('URLSearchParams 输入可用', () => {
  const result = normalizeSearchRequest(new URLSearchParams('q=hello&limit=10&from=2026-01-01'));
  assert.equal(result.ok, true);
  assert.equal(result.params.q, 'hello');
  assert.equal(result.params.limit, 10);
  assert.equal(result.params.from, Date.parse('2026-01-01'));
});

test('parseBoundary 直接导出并处理空值', () => {
  assert.deepEqual(parseBoundary(null), { value: null, valid: true });
  assert.deepEqual(parseBoundary('  '), { value: null, valid: true });
  assert.deepEqual(parseBoundary('1700000000000'), { value: 1700000000000, valid: true });
  assert.deepEqual(parseBoundary('bad'), { value: null, valid: false });
});
