'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planSharedPoolDedupe, backupSharedPoolState } = require('../shared-session-pool.js');

const lineage = (members) => ({ enabled: true, members });

test('共享池去重：当前打开会话优先保留', () => {
  const plan = planSharedPoolDedupe({
    config: {
      sessions: {
        l1: lineage([
          { uid: 'u1', id: 'a' },
          { uid: 'u2', id: 'b' },
        ]),
      },
    },
    rows: [
      { id: 'a', user_id: 'u1', updated_at: 10 },
      { id: 'b', user_id: 'u2', updated_at: 20 },
    ],
    currentUid: 'u2',
    keepSessionId: 'a',
    sizeById: new Map([['a', 10], ['b', 100]]),
    messageIds: new Set(['a', 'b']),
  });
  assert.equal(plan.keep.length, 1);
  assert.equal(plan.keep[0].id, 'a');
  assert.deepEqual(plan.remove.map((item) => item.id), ['b']);
  assert.deepEqual(plan.detach.map((item) => item.id), ['b']);
});

test('共享池去重：有消息的副本优先于空草稿', () => {
  const plan = planSharedPoolDedupe({
    config: {
      sessions: {
        l1: lineage([
          { uid: 'u1', id: 'empty' },
          { uid: 'u2', id: 'full' },
        ]),
      },
    },
    rows: [
      { id: 'empty', user_id: 'u1', updated_at: 100 },
      { id: 'full', user_id: 'u2', updated_at: 10 },
    ],
    currentUid: 'u1',
    sizeById: new Map([['empty', 0], ['full', 100]]),
    messageIds: new Set(['full']),
  });
  assert.equal(plan.keep[0].id, 'full');
  assert.deepEqual(plan.remove.map((item) => item.id), ['empty']);
});

test('共享池去重：分支副本保留并脱离 lineage', () => {
  const plan = planSharedPoolDedupe({
    config: {
      sessions: {
        l1: lineage([
          { uid: 'u1', id: 'a' },
          { uid: 'u2', id: 'b' },
          { uid: 'u2', id: 'branch', branchCopy: true },
        ]),
      },
    },
    rows: [
      { id: 'a', user_id: 'u1', updated_at: 10 },
      { id: 'b', user_id: 'u2', updated_at: 20 },
      { id: 'branch', user_id: 'u2', updated_at: 30 },
    ],
    currentUid: 'u2',
    sizeById: new Map([['a', 100], ['b', 50], ['branch', 40]]),
    messageIds: new Set(['a', 'b', 'branch']),
  });
  assert.equal(plan.keep[0].id, 'a');
  assert.deepEqual(plan.remove.map((item) => item.id), ['b']);
  assert.deepEqual(plan.branches.map((item) => item.id), ['branch']);
  assert.deepEqual(plan.detach.map((item) => item.id).sort(), ['b', 'branch']);
});

test('共享池去重：单成员组与缺失行不产生删除', () => {
  const plan = planSharedPoolDedupe({
    config: {
      sessions: {
        single: lineage([{ uid: 'u1', id: 'a' }]),
        missing: lineage([
          { uid: 'u1', id: 'gone1' },
          { uid: 'u2', id: 'gone2' },
        ]),
      },
    },
    rows: [{ id: 'a', user_id: 'u1', updated_at: 1 }],
    currentUid: 'u1',
    sizeById: new Map(),
    messageIds: new Set(),
  });
  assert.deepEqual(plan.keep, []);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.branches, []);
});

test('共享池备份：复制数据库与 meta 并写入 manifest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-pool-test-'));
  try {
    const db = path.join(root, 'workbuddy.db');
    const meta = path.join(root, 'meta.json');
    fs.writeFileSync(db, 'db-bytes');
    fs.writeFileSync(meta, '{"accounts":{}}');
    const result = backupSharedPoolState({
      appDataDir: root,
      sessionDbPath: db,
      metaPath: meta,
      now: new Date(2026, 0, 2, 3, 4, 5),
    });
    assert.ok(result.dir.includes('shared-pool-backup-20260102-030405'));
    assert.equal(fs.readFileSync(path.join(result.dir, 'workbuddy.db'), 'utf8'), 'db-bytes');
    assert.equal(fs.readFileSync(path.join(result.dir, 'meta.json'), 'utf8'), '{"accounts":{}}');
    const manifest = JSON.parse(fs.readFileSync(path.join(result.dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.files.sort(), ['meta.json', 'workbuddy.db']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
