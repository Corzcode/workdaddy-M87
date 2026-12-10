'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const lib = require('../lib.js');
const automation = require('../automation.js');
const {
  planSharedPoolDedupe,
  sessionSnapshotFingerprint,
  assertBackupDbUsable,
  restoreSharedPoolState,
  readRestoreMarker,
  recoverInterruptedRestore,
} = require('../shared-session-pool.js');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-data-integrity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function memberIds(items) {
  return items.map((item) => item.id).sort();
}

function dedupeOptions(messageFingerprintById) {
  return {
    config: {
      sessions: {
        lineage1: {
          members: [
            { id: 'session-a', uid: 'user-1' },
            { id: 'session-b', uid: 'user-2' },
            { id: 'session-c', uid: 'user-3' },
          ],
        },
      },
    },
    rows: [
      { id: 'session-a', user_id: 'user-1', updated_at: 300, deleted_at: null },
      { id: 'session-b', user_id: 'user-2', updated_at: 200, deleted_at: null },
      { id: 'session-c', user_id: 'user-3', updated_at: 100, deleted_at: null },
    ],
    sizeById: new Map([
      ['session-a', 100],
      ['session-b', 100],
      ['session-c', 100],
    ]),
    messageIds: new Set(['session-a', 'session-b', 'session-c']),
    messageFingerprintById,
    currentUid: 'user-1',
    keepSessionId: 'session-a',
  };
}

test('损坏 meta.json 会抛出带路径和恢复提示的错误，且不会被后续写入覆盖', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  const damaged = '{"accounts":';
  fs.writeFileSync(metaPath, damaged);

  const checkError = (error) => {
    assert.equal(error.code, 'EINVALIDMETA');
    assert.equal(error.path, metaPath);
    assert.match(error.message, /修复或恢复/);
    assert.match(error.message, /未覆盖原文件/);
    return true;
  };
  assert.throws(() => lib.readSharedSessionPool(root), checkError);
  assert.throws(() => lib.writeSharedSessionPool(root, { enabled: true }), checkError);
  assert.equal(fs.readFileSync(metaPath, 'utf8'), damaged);
  assert.deepEqual(fs.readdirSync(root), ['meta.json']);
});

test('meta.json 的非 ENOENT 读取错误不会被当作首次运行', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  fs.mkdirSync(metaPath);

  assert.throws(() => lib.readSharedSessionPool(root), (error) => {
    assert.notEqual(error.code, 'ENOENT');
    assert.equal(error.path, metaPath);
    assert.match(error.message, /修复或恢复/);
    return true;
  });
});

test('meta.json 不存在时允许初始化', t => {
  const root = temporaryRoot(t);
  const settings = lib.writeSharedSessionPool(root, { enabled: true });
  assert.equal(settings.enabled, true);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.equal(saved.sharedSessionPool.enabled, true);
  assert.deepEqual(saved.accounts, {});
});

test('损坏 automations.json 会拒绝读取和写入，原文件保持不变', t => {
  const root = temporaryRoot(t);
  const storePath = path.join(root, 'automations.json');
  const damaged = '{"items":[';
  fs.writeFileSync(storePath, damaged);

  const checkError = (error) => {
    assert.equal(error.code, 'EAUTOMATIONINVALID');
    assert.equal(error.path, storePath);
    assert.match(error.message, /修复或恢复/);
    assert.match(error.message, /未覆盖原文件/);
    return true;
  };
  assert.throws(() => automation.readAutomations(root), checkError);
  assert.throws(() => automation.writeAutomations(root, []), checkError);
  assert.equal(fs.readFileSync(storePath, 'utf8'), damaged);
  assert.deepEqual(fs.readdirSync(root), ['automations.json']);
});

test('automations.json 不存在时允许初始化', t => {
  const root = temporaryRoot(t);
  assert.deepEqual(automation.readAutomations(root), []);
  automation.writeAutomations(root, []);
  assert.deepEqual(automation.readAutomations(root), []);
  assert.equal(fs.readFileSync(path.join(root, 'automations.json'), 'utf8'), '[]\n');
});

test('会话快照指纹覆盖正文与附件，缺失内容时拒绝生成可删除凭据', () => {
  const snapshot = (entries) => ({ files: new Map(entries.map(([relative, semantic]) => [relative, { relative, semantic }])) });
  const left = snapshot([['projects/p/__session__.jsonl', 'transcript-a'], ['tasks/__session__/file.bin', 'attachment-a']]);
  const reordered = { files: new Map([
    ['projects/p/__session__.jsonl', { relative: 'projects/p/b.jsonl', semantic: 'transcript-a' }],
    ['tasks/__session__/file.bin', { relative: 'tasks/b/file.bin', semantic: 'attachment-a' }],
  ]) };
  const changed = snapshot([['projects/p/__session__.jsonl', 'transcript-b'], ['tasks/__session__/file.bin', 'attachment-a']]);
  assert.equal(sessionSnapshotFingerprint(left), sessionSnapshotFingerprint(reordered));
  assert.notEqual(sessionSnapshotFingerprint(left), sessionSnapshotFingerprint(changed));
  assert.equal(sessionSnapshotFingerprint({ files: new Map() }), null);
  assert.equal(sessionSnapshotFingerprint({ files: new Map([['x', { relative: 'x' }]]) }), null);
});

test('共享池去重遇到不同消息指纹时保留整个组分叉，不产生删除', () => {
  const plan = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'fingerprint-a'],
    ['session-b', 'fingerprint-b'],
    ['session-c', 'fingerprint-a'],
  ])));

  assert.deepEqual(plan.remove, []);
  assert.deepEqual(memberIds(plan.branches), ['session-a', 'session-b', 'session-c']);
  assert.deepEqual(memberIds(plan.detach), ['session-a', 'session-b', 'session-c']);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].reason, 'different-message-content');
  assert.equal(plan.lineages, 0);
});

test('共享池去重缺少消息指纹时保守保留整个组，旧调用方忽略 conflicts 也不会删除', () => {
  const plan = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'fingerprint-a'],
    ['session-c', 'fingerprint-a'],
  ])));

  assert.deepEqual(plan.remove, []);
  assert.deepEqual(memberIds(plan.branches), ['session-a', 'session-b', 'session-c']);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].reason, 'missing-message-fingerprint');
});

test('共享池去重仅在全部消息指纹一致时删除冗余副本', () => {
  const plan = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'same-content'],
    ['session-b', 'same-content'],
    ['session-c', 'same-content'],
  ])));

  assert.deepEqual(memberIds(plan.keep), ['session-a']);
  assert.deepEqual(memberIds(plan.remove), ['session-b', 'session-c']);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(memberIds(plan.detach), ['session-b', 'session-c']);
});

test('清理已删除后 lineage 元数据仍可恢复，排除覆盖全部账号', t => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2,
      allSessions: true,
      sessions: {
        lineage1: {
          enabled: true,
          createdAt: 1,
          members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
        },
      },
      sessionIndex: { 'uid-a': { 'sess-a': 'lineage1' }, 'uid-b': { 'sess-b': 'lineage1' } },
      workspaces: {},
      copies: {},
    },
  }, null, 2));

  lib.recordSessionDeletion(root, [{ id: 'sess-a', user_id: 'uid-a' }], {
    preserveMembers: true,
    excludeLineageMembers: true,
  });
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  const lineage = meta.autoCopy.sessions.lineage1;
  assert.deepEqual(lineage.excludedUids.sort(), ['uid-a', 'uid-b'], '清理必须挡住两个账号的重新复制');
  assert.deepEqual(lineage.members.map((member) => member.id).sort(), ['sess-a', 'sess-b'], '成员关系要留给恢复入口');

  // 恢复时按 lineage 解除全部排除，会话重新参与同步。
  assert.equal(lib.clearAutoCopyDeletionExclusions(root, [{ id: 'sess-b', user_id: 'uid-b' }], { lineageWide: true }), 1);
  const restored = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8')).autoCopy.sessions.lineage1;
  assert.deepEqual(restored.excludedUids, []);
});

test('缺少 SQLite 文件头的备份同样拒绝恢复', t => {
  const root = temporaryRoot(t);
  const backupDir = path.join(root, 'shared-pool-backup');
  const backupDbPath = path.join(backupDir, 'workbuddy.db');
  fs.mkdirSync(backupDir);
  fs.writeFileSync(backupDbPath, 'not-a-database');
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  assert.throws(() => assertBackupDbUsable(backupDbPath), { code: 'EBADBACKUP' });
});

test('带 SQLite 头但损坏或不可用的备份抛 EBADBACKUP，恢复不会覆盖当前库', t => {
  const root = temporaryRoot(t);
  const backupDir = path.join(root, 'shared-pool-backup');
  const backupDbPath = path.join(backupDir, 'workbuddy.db');
  const liveDbPath = path.join(root, 'live.db');
  fs.mkdirSync(backupDir);
  fs.writeFileSync(backupDbPath, Buffer.concat([
    Buffer.from('SQLite format 3\u0000', 'binary'),
    Buffer.alloc(4096, 0x5a),
  ]));
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  fs.writeFileSync(liveDbPath, 'live-data-must-survive');

  const checkError = (error) => {
    assert.equal(error.code, 'EBADBACKUP');
    assert.equal(error.backupDbPath, backupDbPath);
    assert.equal(error.backupDir, backupDir);
    return true;
  };
  assert.throws(() => assertBackupDbUsable(backupDbPath), checkError);
  assert.throws(() => restoreSharedPoolState({
    appDataDir: root,
    sessionDbPath: liveDbPath,
    backupDir,
  }), checkError);
  assert.equal(fs.readFileSync(liveDbPath, 'utf8'), 'live-data-must-survive');
});

// ---- 恢复中断标记 ----

const { DatabaseSync } = require('node:sqlite');

function writeSqliteDb(file, value) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function readSqliteValue(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT v FROM t ORDER BY rowid').get();
    return row ? String(row.v) : '';
  } finally {
    db.close();
  }
}

function markerFixture(root, undoDir) {
  const markerPath = path.join(root, '.shared-pool-restore-inflight.json');
  fs.writeFileSync(markerPath, JSON.stringify({
    undoDir,
    dbFileName: 'workbuddy.db',
    sessionDbPath: path.join(root, 'workbuddy.db'),
    startedAt: new Date().toISOString(),
    pid: 0,
  }, null, 2));
  return markerPath;
}

test('恢复中断：主库损坏时用 undo 快照写回，并清理标记与残留 sidecar', t => {
  const root = temporaryRoot(t);
  const liveDb = path.join(root, 'workbuddy.db');
  const undoDir = path.join(root, '.shared-restore-undo-4242-1000');
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, 'workbuddy.db'), 'old-data');
  // 主库被覆盖到一半：既没有有效文件头，还残留一份旧 WAL。
  fs.writeFileSync(liveDb, 'half-overwritten');
  fs.writeFileSync(liveDb + '-wal', 'stale-wal');
  const markerPath = markerFixture(root, undoDir);
  assert.ok(readRestoreMarker(root), '标记必须可被读取');

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, true);
  assert.equal(readSqliteValue(liveDb), 'old-data', '必须恢复 undo 快照里的旧库');
  assert.equal(fs.existsSync(liveDb + '-wal'), false, 'undo 快照里没有的 sidecar 必须移除');
  assert.equal(fs.existsSync(markerPath), false, '恢复成功后必须删除标记');
  assert.equal(fs.existsSync(undoDir), false, '恢复成功后清理 undo 快照');
});

test('恢复中断：主库仍有效时只清标记，不覆盖当前数据', t => {
  const root = temporaryRoot(t);
  const liveDb = path.join(root, 'workbuddy.db');
  const undoDir = path.join(root, '.shared-restore-undo-4242-2000');
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, 'workbuddy.db'), 'old-data');
  writeSqliteDb(liveDb, 'current-data');
  const markerPath = markerFixture(root, undoDir);

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'db-valid');
  assert.equal(readSqliteValue(liveDb), 'current-data', '有效主库不能被旧快照覆盖');
  assert.equal(fs.existsSync(markerPath), false, '标记必须清除');
});

test('恢复中断：没有标记时不做任何操作', t => {
  const root = temporaryRoot(t);
  const liveDb = path.join(root, 'workbuddy.db');
  fs.writeFileSync(liveDb, 'untouched');
  assert.equal(readRestoreMarker(root), null);
  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'no-marker');
  assert.equal(fs.readFileSync(liveDb, 'utf8'), 'untouched');
  assert.deepEqual(fs.readdirSync(root), ['workbuddy.db']);
});

test('恢复中断：undo 目录缺失时保留标记且不报错', t => {
  const root = temporaryRoot(t);
  const markerPath = markerFixture(root, path.join(root, '.shared-restore-undo-4242-3000'));
  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'undo-missing');
  assert.ok(fs.existsSync(markerPath), '无法处理时标记必须保留');
});
