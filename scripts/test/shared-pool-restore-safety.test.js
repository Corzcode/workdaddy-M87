'use strict';

// 共享池恢复链的三条安全边界：
//   1. 上次恢复中断时不允许静默继续覆盖：in-progress / db-locked / undo-missing
//      必须能被区分，不可继续的原因要作为结构化结果回到接口层。
//   2. 覆盖成功后先 fsync 主库与 sidecar、再跑完整性校验，通过后才删 undo 快照
//      与中断标记；校验失败必须两者都保留，下次启动还能回滚。
//   3. 库文件被整体替换后必须失效 session-db 的只读连接缓存，否则之后的查询
//      会一直返回替换前的数据。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  recoverInterruptedRestore,
  restoreSharedPoolState,
  readRestoreMarker,
} = require('../shared-session-pool.js');
const { createSessionDb, invalidateReadCache } = require('../session-db.js');

let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* 老版本 Node 直接跳过 */ }
const hasNodeSqlite = !!(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function');

const MARKER_NAME = '.shared-pool-restore-inflight.json';
const UNDO_PREFIX = '.shared-restore-undo-';
const DB_NAME = 'workbuddy.db';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-restore-safety-'));
  t.after(() => {
    invalidateReadCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeSqliteDb(file, value) {
  const db = new nodeSqlite.DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function readSqliteValue(file) {
  const db = new nodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT v FROM t ORDER BY rowid').get();
    return row ? String(row.v) : '';
  } finally {
    db.close();
  }
}

function undoDirName(stamp) {
  return UNDO_PREFIX + process.pid + '-' + stamp;
}

function writeMarker(root, marker) {
  fs.writeFileSync(path.join(root, MARKER_NAME), JSON.stringify({
    dbFileName: DB_NAME,
    sessionDbPath: path.join(root, DB_NAME),
    startedAt: new Date().toISOString(),
    pid: 0,
    ...marker,
  }, null, 2));
  return path.join(root, MARKER_NAME);
}

function makeBackup(root, value) {
  const backupDir = path.join(root, 'shared-pool-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  writeSqliteDb(path.join(backupDir, DB_NAME), value);
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  return backupDir;
}

function undoDirsIn(root) {
  return fs.readdirSync(root).filter((name) => name.startsWith(UNDO_PREFIX));
}

// 与 daemon 的 SESSION_DB 一致的构造方式（dbPath 传函数 → 宿主会话库复用只读连接），
// 同时统计只读连接的打开次数，用来证明缓存被复用/被失效。
function countingSessionDb(dbPath) {
  const stats = { reads: 0 };
  const counting = {
    DatabaseSync: class extends nodeSqlite.DatabaseSync {
      constructor(...args) {
        super(...args);
        if (args[1] && args[1].readOnly) stats.reads += 1;
      }
    },
  };
  return { db: createSessionDb({ dbPath: () => dbPath, nodeSqlite: counting }), stats };
}

test('上次恢复属于仍在运行的进程时返回 in-progress（阻断，不覆盖主库）', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const undoDir = path.join(root, undoDirName('1000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  // process.ppid 一定存活，且不等于当前进程。
  const markerPath = writeMarker(root, { undoDir, pid: process.ppid });
  assert.ok(readRestoreMarker(root), '标记必须可读');

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'in-progress');
  assert.equal(result.blocked, true, '另一个进程仍在恢复时必须阻断');
  assert.equal(readSqliteValue(liveDb), 'live-data', '不能抢走别人的 undo 快照写回');
  assert.ok(fs.existsSync(markerPath), '阻断时标记必须保留');
  assert.ok(fs.existsSync(undoDir), '阻断时 undo 快照必须保留');
});

test('主库被官方客户端占用时返回 db-locked 并保留标记与 undo', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const undoDir = path.join(root, undoDirName('2000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  const markerPath = writeMarker(root, { undoDir });

  const locker = new nodeSqlite.DatabaseSync(liveDb);
  let result;
  try {
    locker.exec('BEGIN EXCLUSIVE');
    result = recoverInterruptedRestore(root);
  } finally {
    try { locker.exec('ROLLBACK'); } catch (_) {}
    locker.close();
  }
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'db-locked');
  assert.equal(result.blocked, true, '库被占用时不能把它当成损坏写回 undo');
  assert.ok(fs.existsSync(markerPath));
  assert.ok(fs.existsSync(undoDir));
  assert.equal(readSqliteValue(liveDb), 'live-data');
});

test('undo 快照丢失时返回 undo-missing，标记保留但不再阻断本次恢复', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const markerPath = writeMarker(root, { undoDir: path.join(root, undoDirName('3000')) });

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'undo-missing');
  assert.equal(result.blocked, false, '没有回滚点，但阻断会让用户彻底没有出路');
  assert.ok(fs.existsSync(markerPath), '无法处理的标记必须保留');

  // 用户主动「恢复备份」仍然可以继续，但原因必须结构化回到接口层。
  const backupDir = makeBackup(root, 'backup-data');
  const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });
  assert.equal(readSqliteValue(liveDb), 'backup-data');
  assert.equal(restored.interruptedRestore && restored.interruptedRestore.reason, 'undo-missing',
    '上次未完成的恢复原因必须带回给调用方');
  assert.equal(fs.existsSync(markerPath), false, '本次恢复成功后标记必须清除');
});

test('上次恢复被占用时恢复备份直接返回结构化原因，不静默继续覆盖', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const undoDir = path.join(root, undoDirName('4000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  writeMarker(root, { undoDir });
  const backupDir = makeBackup(root, 'backup-data');

  const locker = new nodeSqlite.DatabaseSync(liveDb);
  let failure = null;
  try {
    locker.exec('BEGIN EXCLUSIVE');
    try {
      restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });
    } catch (error) {
      failure = error;
    }
  } finally {
    try { locker.exec('ROLLBACK'); } catch (_) {}
    locker.close();
  }

  assert.ok(failure, '上次恢复不可继续时必须失败关闭');
  assert.equal(failure.code, 'ERESTOREINTERRUPTED', '必须是结构化的恢复原因，而不是“库不可读”');
  assert.equal(failure.reason, 'db-locked');
  assert.equal(failure.restoreInterrupted, true);
  assert.equal(failure.status, 409);
  assert.equal(failure.retryable, true, '关掉客户端后重试即可');
  assert.equal(readSqliteValue(liveDb), 'live-data', '主库不能被继续覆盖');
  assert.equal(readSqliteValue(path.join(backupDir, DB_NAME)), 'backup-data', '备份本身不能被破坏');
});

test('覆盖成功后先落盘校验，再清理 undo 快照与中断标记', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const backupDir = makeBackup(root, 'backup-data');

  const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });
  assert.equal(restored.backupDir, undefined);
  assert.equal(restored.dir, backupDir);
  assert.equal(restored.interruptedRestore, null, '没有未完成的恢复时不应报告中断');
  assert.equal(readSqliteValue(liveDb), 'backup-data');
  assert.equal(fs.existsSync(path.join(root, MARKER_NAME)), false, '校验通过后才允许删除标记');
  assert.deepEqual(undoDirsIn(root), [], '校验通过后才允许删除 undo 快照');
});

test('覆盖后完整性校验失败时保留 undo 与标记，下次启动仍能回滚', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const backupDir = makeBackup(root, 'backup-data');

  // 备份本身是完好的（assertBackupDbUsable 会通过），只让“覆盖主库”这一步写出半截数据。
  const fsOps = {
    copyFileSync: (source, target) => {
      if (path.resolve(target) === path.resolve(liveDb)) {
        fs.writeFileSync(target, 'half-written-garbage');
        return;
      }
      fs.copyFileSync(source, target);
    },
  };
  const failure = (() => {
    try {
      restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir, fsOps });
      return null;
    } catch (error) {
      return error;
    }
  })();

  assert.ok(failure, '校验失败必须失败关闭');
  assert.equal(failure.code, 'ERESTOREINCOMPLETE');
  assert.equal(failure.sessionDbPath, liveDb);
  assert.equal(failure.retryable, false);
  assert.equal(undoDirsIn(root).length, 1, '校验失败必须保留 undo 快照');
  const markerPath = path.join(root, MARKER_NAME);
  assert.ok(fs.existsSync(markerPath), '校验失败必须保留中断标记，下次启动才能回滚');

  // 下次启动的恢复链必须把覆盖前的库写回来。
  const recovery = recoverInterruptedRestore(root);
  assert.equal(recovery.recovered, true);
  assert.equal(readSqliteValue(liveDb), 'live-data', '回滚必须恢复覆盖前的数据');
  assert.equal(fs.existsSync(markerPath), false);
  assert.deepEqual(undoDirsIn(root), []);
});

test('恢复覆盖主库后，复用中的只读连接必须读到恢复后的数据', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const { db, stats } = countingSessionDb(liveDb);
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'live-data', '先建立并缓存只读连接');
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'live-data');
  assert.equal(stats.reads, 1, '同一路径必须复用同一个只读连接');

  const backupDir = makeBackup(root, 'backup-data');
  restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });

  const rows = await db.all('SELECT v FROM t ORDER BY rowid;');
  assert.equal(rows[0].v, 'backup-data', '恢复后必须失效只读连接缓存，否则会一直返回恢复前的旧数据');
  assert.equal(stats.reads, 2, '恢复覆盖主库后必须重建只读连接');
});

test('中断回滚写回 undo 快照后，复用中的只读连接必须读到回滚后的数据', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const { db, stats } = countingSessionDb(liveDb);
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'live-data');
  assert.equal(stats.reads, 1);

  const undoDir = path.join(root, undoDirName('5000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  const markerPath = writeMarker(root, { undoDir });
  // 模拟“覆盖到一半”的主库：文件头都没了。
  fs.truncateSync(liveDb, 0);

  const recovery = recoverInterruptedRestore(root);
  assert.equal(recovery.recovered, true);
  assert.equal(readSqliteValue(liveDb), 'undo-data');
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'undo-data',
    '回滚后必须失效只读连接缓存');
  assert.equal(stats.reads, 2, '回滚写回主库后必须重建只读连接');
});
