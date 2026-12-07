'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  journalPath,
  startJournal,
  advanceJournal,
  markJournalFailure,
  readJournal,
  inspectJournal,
  clearJournal,
  collectMessageSnapshots,
  verifyMessageSnapshot,
  verifyMessageSnapshots,
} = require('../shared-pool-journal.js');

function makeRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function basePlan() {
  return {
    backupDir: 'C:\\Users\\test\\AppData\\Roaming\\WorkDaddy\\shared-pool-backup',
    keep: [{ id: 'keep-1', uid: 'u1', lineageId: 'lineage-1' }],
    remove: [{
      id: 'remove-1',
      uid: 'u2',
      lineageId: 'lineage-1',
      file: { path: 'C:\\data\\projects\\p1\\remove-1.jsonl', size: 10, mtimeMs: 123, exists: true },
    }],
    branches: [{ id: 'branch-1', uid: 'u2', lineageId: 'lineage-2' }],
  };
}

test('journal 状态机：PREPARED -> APPLYING -> DB_COMMITTED -> COMPLETED 并自动清理残留', () => {
  const root = makeRoot('wbs-journal-progress-');
  try {
    const started = startJournal(root, basePlan());
    assert.equal(started.stage, 'PREPARED');
    assert.ok(started.operationId);
    assert.equal(started.backupDir, basePlan().backupDir);
    assert.equal(started.keep.length, 1);
    assert.equal(started.remove.length, 1);
    assert.equal(started.remove[0].file.size, 10);
    assert.equal(started.error, null);

    // 原子写不应留下临时文件。
    const temps = fs.readdirSync(root).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(temps, []);

    assert.equal(readJournal(root).stage, 'PREPARED');
    assert.equal(advanceJournal(root, 'APPLYING').stage, 'APPLYING');
    assert.equal(advanceJournal(root, 'DB_COMMITTED').stage, 'DB_COMMITTED');
    const completed = advanceJournal(root, 'COMPLETED');
    assert.equal(completed.stage, 'COMPLETED');
    assert.ok(completed.updatedAt);

    // COMPLETED 的残留 journal 视为已完成：inspect 返回 false 并自动清理。
    const inspection = inspectJournal(root);
    assert.equal(inspection.recoveryRequired, false);
    assert.equal(inspection.journal.stage, 'COMPLETED');
    assert.equal(fs.existsSync(journalPath(root)), false);
    assert.equal(inspectJournal(root).recoveryRequired, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('journal 中断：APPLYING 阶段退出后 inspectJournal 要求恢复', () => {
  const root = makeRoot('wbs-journal-interrupt-');
  try {
    startJournal(root, basePlan());
    advanceJournal(root, 'APPLYING');
    const inspection = inspectJournal(root);
    assert.equal(inspection.recoveryRequired, true);
    assert.equal(inspection.journal.stage, 'APPLYING');
    assert.match(inspection.reason, /恢复备份/);
    assert.equal(inspectJournal(root).recoveryRequired, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('journal 损坏：不抛出、要求恢复并保留损坏文件，清理后恢复正常', () => {
  const root = makeRoot('wbs-journal-corrupt-');
  try {
    fs.writeFileSync(journalPath(root), '{ not valid json', 'utf8');
    let inspection;
    assert.doesNotThrow(() => { inspection = inspectJournal(root); });
    assert.equal(inspection.recoveryRequired, true);
    assert.equal(inspection.journal, null);
    assert.match(inspection.reason, /损坏/);
    assert.equal(fs.existsSync(journalPath(root)), false);
    assert.ok(fs.readdirSync(root).some((name) => name.startsWith('shared-pool-journal.corrupt-')));
    // 隔离后的损坏记录必须持续阻止再次去重，不能因下一次状态轮询而消失。
    const repeated = inspectJournal(root);
    assert.equal(repeated.recoveryRequired, true);
    assert.match(repeated.reason, /损坏/);

    assert.doesNotThrow(() => clearJournal(root));
    assert.equal(inspectJournal(root).recoveryRequired, false);
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('shared-pool-journal.corrupt-')), false);

    // 清理后可重新开始一次去重。
    startJournal(root, basePlan());
    assert.equal(readJournal(root).stage, 'PREPARED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('journal 非法倒退与重复标记失败都会抛错', () => {
  const root = makeRoot('wbs-journal-illegal-');
  try {
    startJournal(root, basePlan());
    assert.throws(() => advanceJournal(root, 'DB_COMMITTED'), /不能从 PREPARED 推进到 DB_COMMITTED/);
    assert.throws(() => advanceJournal(root, 'COMPLETED'), /不能从 PREPARED 推进到 COMPLETED/);
    assert.throws(() => advanceJournal(root, 'NOT_A_STAGE'), /未知阶段/);

    advanceJournal(root, 'APPLYING');
    assert.throws(() => advanceJournal(root, 'APPLYING'), /不能从 APPLYING 推进到 APPLYING/);
    assert.throws(() => advanceJournal(root, 'PREPARED'), /不能从 APPLYING 推进到 PREPARED/);

    const failure = markJournalFailure(root, 'ROLLBACK_REQUIRED', new Error('附件变化'));
    assert.equal(failure.stage, 'ROLLBACK_REQUIRED');
    assert.equal(failure.error.stage, 'APPLYING');
    assert.equal(failure.error.message, '附件变化');
    assert.throws(() => markJournalFailure(root, 'RECOVERY_REQUIRED', new Error('重复')), /已标记过失败/);
    assert.throws(() => advanceJournal(root, 'DB_COMMITTED'), /不能从 ROLLBACK_REQUIRED 推进到 DB_COMMITTED/);
    assert.throws(() => markJournalFailure(root, 'APPLYING', new Error('无效阶段')), /失败阶段无效/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('journal 结束阶段后不能再次推进', () => {
  const root = makeRoot('wbs-journal-completed-');
  try {
    startJournal(root, basePlan());
    advanceJournal(root, 'APPLYING');
    advanceJournal(root, 'DB_COMMITTED');
    advanceJournal(root, 'COMPLETED');
    assert.throws(() => advanceJournal(root, 'PREPARED'), /不能从 COMPLETED 推进到 PREPARED/);
    assert.throws(() => advanceJournal(root, 'APPLYING'), /不能从 COMPLETED 推进到 APPLYING/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('附件快照：存在且大小一致通过，缺失或大小变化返回 changed', () => {
  const root = makeRoot('wbs-journal-snapshot-');
  try {
    const dataRoot = path.join(root, 'data');
    const project = path.join(dataRoot, 'projects', 'project-1');
    fs.mkdirSync(project, { recursive: true });
    const file = path.join(project, 'session-a.jsonl');
    fs.writeFileSync(file, 'hello');
    // 目录与同名 .jsonl 应被忽略，不能当成消息文件。
    fs.mkdirSync(path.join(project, 'session-dir.jsonl'));

    const snapshots = collectMessageSnapshots(dataRoot, ['session-a', 'session-missing', 'session-dir']);
    const byId = new Map(snapshots.map((item) => [item.id, item]));
    assert.equal(byId.get('session-a').exists, true);
    assert.equal(byId.get('session-a').size, 5);
    assert.equal(byId.get('session-a').path, path.resolve(file));
    assert.equal(byId.get('session-missing').exists, false);
    assert.equal(byId.get('session-dir').exists, false);

    assert.deepEqual(verifyMessageSnapshots(snapshots), { ok: true, changed: [] });
    assert.equal(verifyMessageSnapshot(byId.get('session-a')), true);
    assert.equal(verifyMessageSnapshot(byId.get('session-missing')), true);

    // 大小变化 => changed。
    fs.appendFileSync(file, '!');
    assert.deepEqual(verifyMessageSnapshots(snapshots), { ok: false, changed: ['session-a'] });

    // 恢复原大小后重新快照，再删除文件 => changed。
    fs.writeFileSync(file, 'hello');
    const fresh = collectMessageSnapshots(dataRoot, ['session-a']);
    assert.equal(verifyMessageSnapshots(fresh).ok, true);
    fs.rmSync(file);
    assert.deepEqual(verifyMessageSnapshots(fresh), { ok: false, changed: ['session-a'] });
    assert.equal(verifyMessageSnapshot(fresh[0]), false);

    // 计划时没有消息文件：删除前出现新文件 => changed，必须中止删除。
    const absent = collectMessageSnapshots(dataRoot, ['session-new']);
    assert.equal(absent[0].exists, false);
    assert.equal(verifyMessageSnapshots(absent).ok, true);
    fs.writeFileSync(path.join(project, 'session-new.jsonl'), 'new');
    assert.deepEqual(verifyMessageSnapshots(absent), { ok: false, changed: ['session-new'] });
    assert.equal(verifyMessageSnapshot(absent[0], dataRoot), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
