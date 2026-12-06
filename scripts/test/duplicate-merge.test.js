'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateDuplicateMergeMembers } = require('../auto-copy-audit.js');

function lineage(members) {
  return { enabled: true, members };
}

test('同一 uid 的两个合法成员可以合并', () => {
  const group = lineage([
    { uid: 'u1', id: 's1' },
    { uid: 'u1', id: 's1-copy' },
    { uid: 'u2', id: 's2' },
  ]);
  assert.deepEqual(validateDuplicateMergeMembers(group, 'u1', 's1', 's1-copy'), { ok: true });
});

test('会话组不存在返回 404', () => {
  const result = validateDuplicateMergeMembers(undefined, 'u1', 's1', 's1-copy');
  assert.deepEqual(result, { ok: false, status: 404, error: '会话组不存在' });
});

test('缺少参数返回 400', () => {
  const group = lineage([{ uid: 'u1', id: 's1' }, { uid: 'u1', id: 's1-copy' }]);
  for (const args of [['', 's1', 's1-copy'], ['u1', '', 's1-copy'], ['u1', 's1', ''], [undefined, undefined, undefined]]) {
    const result = validateDuplicateMergeMembers(group, ...args);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.error, '缺少合并参数');
  }
});

test('保留与移除相同时返回 400', () => {
  const group = lineage([{ uid: 'u1', id: 's1' }, { uid: 'u1', id: 's1-copy' }]);
  const result = validateDuplicateMergeMembers(group, 'u1', 's1', 's1');
  assert.deepEqual(result, { ok: false, status: 400, error: '保留与移除的会话不能相同' });
});

test('非同一 uid 的成员不能合并', () => {
  const group = lineage([{ uid: 'u1', id: 's1' }, { uid: 'u2', id: 's2' }]);
  for (const [keepId, removeId] of [['s1', 's2'], ['s1', 'missing'], ['missing', 's1']]) {
    const result = validateDuplicateMergeMembers(group, 'u1', keepId, removeId);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.error, '保留与移除的会话都必须是该会话组中同一账号的成员');
  }
});
