'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  planSharedPoolDedupe,
  backupSharedPoolState,
  restoreSharedPoolState,
  mergeRestoredSharedPoolMeta,
} = require('../shared-session-pool.js');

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

test('共享池备份：固定单份目录，重复备份覆盖旧文件并清理时间戳旧目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-pool-test-'));
  try {
    const db = path.join(root, 'workbuddy.db');
    const meta = path.join(root, 'meta.json');
    fs.writeFileSync(db, 'db-v1');
    fs.writeFileSync(meta, '{"accounts":{}}');
    // 模拟旧版本留下的时间戳备份目录。
    const legacy = path.join(root, 'shared-pool-backup-20260101-000000');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'workbuddy.db'), 'legacy');
    fs.writeFileSync(path.join(legacy, 'meta.json'), '{}');

    const first = backupSharedPoolState({
      appDataDir: root,
      sessionDbPath: db,
      metaPath: meta,
      now: new Date(2026, 0, 2, 3, 4, 5),
    });
    assert.equal(path.basename(first.dir), 'shared-pool-backup');
    assert.equal(first.replaced, false);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(fs.readFileSync(path.join(first.dir, 'workbuddy.db'), 'utf8'), 'db-v1');

    fs.writeFileSync(db, 'db-v2');
    fs.writeFileSync(meta, '{"accounts":{"a":1}}');
    const second = backupSharedPoolState({
      appDataDir: root,
      sessionDbPath: db,
      metaPath: meta,
      now: new Date(2026, 0, 3, 3, 4, 5),
    });
    assert.equal(second.dir, first.dir);
    assert.equal(second.replaced, true);
    const backups = fs.readdirSync(root).filter((name) => name.startsWith('shared-pool-backup'));
    assert.deepEqual(backups, ['shared-pool-backup']);
    assert.equal(fs.readFileSync(path.join(second.dir, 'workbuddy.db'), 'utf8'), 'db-v2');
    const manifest = JSON.parse(fs.readFileSync(path.join(second.dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.files.sort(), ['meta.json', 'workbuddy.db']);
    assert.equal(manifest.createdAt, new Date(2026, 0, 3, 3, 4, 5).toISOString());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('共享池恢复：覆盖数据库、同步 sidecar 并回滚失败路径', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-pool-restore-'));
  try {
    const db = path.join(root, 'workbuddy.db');
    const meta = path.join(root, 'meta.json');
    fs.writeFileSync(db, 'backup-db');
    fs.writeFileSync(db + '-wal', 'backup-wal');
    fs.writeFileSync(meta, '{"accounts":{"old":1},"autoCopy":{"allSessions":true}}');
    const backup = backupSharedPoolState({
      appDataDir: root,
      sessionDbPath: db,
      metaPath: meta,
      now: new Date(2026, 0, 2, 3, 4, 5),
    });

    fs.writeFileSync(db, 'current-db');
    fs.writeFileSync(db + '-wal', 'current-wal');
    fs.writeFileSync(db + '-shm', 'current-shm');
    const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: db, backupDir: backup.dir });
    assert.equal(fs.readFileSync(db, 'utf8'), 'backup-db');
    assert.equal(fs.readFileSync(db + '-wal', 'utf8'), 'backup-wal');
    assert.equal(fs.existsSync(db + '-shm'), false);
    assert.equal(restored.meta.autoCopy.allSessions, true);
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('.shared-pool-restore')), false);

    const restoredMeta = mergeRestoredSharedPoolMeta(meta, restored.meta, { enabled: false, disabledAt: 1 });
    assert.equal(restoredMeta.accounts.old, 1);
    assert.equal(restoredMeta.autoCopy.allSessions, true);
    assert.equal(restoredMeta.sharedSessionPool.enabled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
