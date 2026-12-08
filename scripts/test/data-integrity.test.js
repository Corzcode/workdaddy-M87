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
