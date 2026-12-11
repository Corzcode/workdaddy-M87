'use strict';

// 共享会话池的纯逻辑与备份工具。
//
// 池模式的核心是「单份数据 + 归属转移」：所有账号共用同一批物理会话，
// 切换账号时只改 sessions.user_id，不复制任何消息文件。首次开启前需要把
// 历史自动同步留下的同源副本合并成一份，否则同一个会话仍会占用多份磁盘。
//
// 本模块不做数据库写入，方便单元测试；真正的删除与迁移由 daemon 执行。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { invalidateReadCache } = require('./session-db.js');

function text(value) {
  return value == null ? '' : String(value).trim();
}

function memberKey(uid, id) {
  return text(uid) + '\u0000' + text(id);
}

// 使用 session-sync 的语义哈希（忽略账号/会话 id 与 session-meta 激活事件），
// 同时覆盖正文和附件。只有完整快照才能生成指纹；缺文件、读取出错都不能删副本。
function sessionSnapshotFingerprint(snapshot) {
  if (!snapshot || !(snapshot.files instanceof Map) || snapshot.files.size === 0) return null;
  const entries = [];
  for (const [logicalPath, entry] of snapshot.files) {
    const relative = text(logicalPath);
    const hash = text(entry && (entry.semantic || entry.hash));
    if (!relative || !hash) return null;
    entries.push([relative, hash]);
  }
  entries.sort((left, right) => left[0].localeCompare(right[0]));
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

// 选择 canonical 时的优先级：
//   1. 有消息文件的副本（避免留下空草稿而误删唯一正文）
//   2. 用户当前打开的会话
//   3. 文件体积更大（附件更全）
//   4. 当前登录账号的副本
//   5. 最近更新
// “有消息”排在最前，是因为一旦选中无消息副本，用户会直接丢失整段会话；
// 当前打开的会话通常有消息，因此仍会优先保留。
function compareCandidate(left, right, context) {
  const keepId = context.keepSessionId;
  const messages = context.messageIds;
  const sizes = context.sizeById;
  const currentUid = context.currentUid;
  const score = (item) => {
    const size = Number(sizes && sizes.get(item.id));
    return [
      !messages || messages.has(item.id) ? 1 : 0,
      item.id === keepId ? 1 : 0,
      Number.isFinite(size) && size > 0 ? size : 0,
      item.uid === currentUid ? 1 : 0,
      Number(item.updatedAt) || 0,
    ];
  };
  const a = score(left);
  const b = score(right);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function pickCanonical(candidates, context) {
  let best = null;
  for (const item of candidates) {
    if (!best || compareCandidate(item, best, context) > 0) best = item;
  }
  return best;
}

/**
 * 计算共享池开启前的去重计划。
 *
 * config: readAutoCopyConfig() 的返回值，只需要 sessions 与 sessionIndex。
 * rows: [{ id, user_id, updated_at, deleted_at }]，只传未删除的会话。
 * sizeById: Map<sessionId, bytes>
 * messageIds: Set<sessionId>，有正文消息文件的会话
 * messageFingerprintById: Map<sessionId, fingerprint>，消息内容语义指纹
 * currentUid: 当前登录账号
 * keepSessionId: 用户当前打开的会话
 *
 * 返回：
 *   keep      — 每个多副本会话组保留的成员
 *   remove    — 需要删除数据库行与文件的成员
 *   branches  — branchCopy 或无法证明同源的成员：保留文件，但从 lineage 中脱离
 *   conflicts — 因指纹缺失或不同而保留的整个非 branchCopy 组
 *   detach    — remove + branches，交给 lib 一次性清理 lineage
 */
function planSharedPoolDedupe(options = {}) {
  const config = options.config || {};
  const rows = Array.isArray(options.rows) ? options.rows : [];
  const sessions = config.sessions && typeof config.sessions === 'object' ? config.sessions : {};
  const currentUid = text(options.currentUid);
  const keepSessionId = text(options.keepSessionId);
  const messageFingerprintById = options.messageFingerprintById instanceof Map
    ? options.messageFingerprintById : null;
  const context = {
    currentUid,
    keepSessionId,
    sizeById: options.sizeById instanceof Map ? options.sizeById : new Map(),
    messageIds: options.messageIds instanceof Set ? options.messageIds : null,
  };
  const fingerprintFor = (id) => {
    if (!messageFingerprintById || !messageFingerprintById.has(id)) return null;
    const value = messageFingerprintById.get(id);
    return typeof value === 'string' && value.trim() ? value : null;
  };

  const rowById = new Map();
  for (const row of rows) {
    const id = text(row && row.id);
    if (!id) continue;
    if (row.deleted_at !== null && row.deleted_at !== undefined && Number(row.deleted_at) > 0) continue;
    rowById.set(id, {
      id,
      uid: text(row.user_id),
      updatedAt: Number(row.updated_at) || 0,
    });
  }

  const keep = [];
  const remove = [];
  const branches = [];
  const conflicts = [];
  const detach = [];

  for (const lineageId of Object.keys(sessions)) {
    const lineage = sessions[lineageId];
    const members = Array.isArray(lineage && lineage.members) ? lineage.members : [];
    const seenIds = new Set();
    const candidates = [];
    const branchMembers = [];
    for (const member of members) {
      const id = text(member && member.id);
      const uid = text(member && member.uid);
      if (!id || !uid || seenIds.has(id)) continue;
      seenIds.add(id);
      const row = rowById.get(id);
      if (!row) continue;
      // 以数据库实际归属为准，避免 meta 中过期的 uid 干扰选择。
      const item = { lineageId, uid: row.uid, id, updatedAt: row.updatedAt };
      if (member.branchCopy === true) branchMembers.push(item);
      else candidates.push(item);
    }
    if (!candidates.length && !branchMembers.length) continue;
    // 分支副本属于用户主动分叉的内容，只脱离 lineage，不参与合并。
    for (const item of branchMembers) {
      branches.push(item);
      detach.push(item);
    }
    if (candidates.length < 2) continue;
    const fingerprints = candidates.map((item) => fingerprintFor(item.id));
    const missingFingerprint = fingerprints.some((fingerprint) => fingerprint === null);
    const differentContent = !missingFingerprint && new Set(fingerprints).size > 1;
    if (missingFingerprint || differentContent) {
      // 没有内容指纹，或指纹不同，都无法证明这些物理副本只是同源冗余。
      // 整个组保留并脱离 lineage；remove 为空，旧 daemon 即使忽略 conflicts 也不会删除。
      const conflict = {
        lineageId,
        members: candidates.slice(),
        reason: missingFingerprint ? 'missing-message-fingerprint' : 'different-message-content',
      };
      conflicts.push(conflict);
      branches.push(...candidates);
      detach.push(...candidates);
      continue;
    }
    const canonical = pickCanonical(candidates, context);
    if (!canonical) continue;
    keep.push(canonical);
    for (const item of candidates) {
      if (item.id === canonical.id) continue;
      remove.push(item);
      detach.push(item);
    }
  }

  return { keep, remove, branches, conflicts, detach, lineages: keep.length };
}

const BACKUP_DIR_NAME = 'shared-pool-backup';
// 旧版本按时间戳生成备份目录；新版本固定为单份备份，升级后顺带清理这些遗留目录。
const LEGACY_BACKUP_RE = /^shared-pool-backup-\d{8}-\d{6}(-\d+)?$/;

function pad2(value) {
  return String(value).padStart(2, '0');
}

// 被顶下来的旧备份改用 legacy 时间戳名：resolveSharedPoolBackupDir() 本来就认
// 这个格式，面板「恢复备份」因此仍能发现它；而 .shared-pool-backup.old-<ts> 这种
// 名字既不被 resolver 识别，又会被临时目录清理逻辑当成残留删掉。
function legacyBackupName(appDataDir, now) {
  const stamp = '' + now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) +
    '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds());
  let candidate = path.join(text(appDataDir), BACKUP_DIR_NAME + '-' + stamp);
  let n = 1;
  while (fs.existsSync(candidate)) candidate = path.join(text(appDataDir), BACKUP_DIR_NAME + '-' + stamp + '-' + (n++));
  return candidate;
}

function isPathInside(parent, target) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 备份里的主库文件名跟着客户端走：WorkDaddy 备份 workbuddy.db，CodeDaddy
// 备份 codebuddy.db（它的会话在 ~/.codebuddy/codebuddy.db 的 catalog）。
// 目录与 manifest 结构完全一致，面板不需要区分两种客户端。
function dbFileNameOf(value) {
  const name = text(value);
  return name && /^[A-Za-z0-9._-]+\.db$/.test(name) ? name : 'workbuddy.db';
}

function isBackupDirectory(dir, dbFileName) {
  const dbName = dbFileNameOf(dbFileName);
  try {
    return fs.statSync(dir).isDirectory() &&
      fs.statSync(path.join(dir, dbName)).isFile() &&
      fs.statSync(path.join(dir, 'meta.json')).isFile();
  } catch (_) {
    return false;
  }
}

function sharedPoolBackupDir(appDataDir) {
  return path.join(text(appDataDir), BACKUP_DIR_NAME);
}

// 固定目录优先；升级前留下的时间戳目录仍可被识别，保证老用户开启着共享池时也能直接恢复。
function resolveSharedPoolBackupDir(appDataDir, preferredDir, dbFileName) {
  const root = text(appDataDir);
  if (!root) return '';
  const fixed = sharedPoolBackupDir(root);
  if (isBackupDirectory(fixed, dbFileName)) return fixed;
  const preferred = text(preferredDir);
  if (preferred && path.basename(preferred).startsWith('shared-pool-backup-') &&
      isPathInside(root, preferred) && isBackupDirectory(preferred, dbFileName)) {
    return preferred;
  }
  let newest = '';
  let newestMtime = -1;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !LEGACY_BACKUP_RE.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      if (!isBackupDirectory(dir, dbFileName)) continue;
      let mtime = 0;
      try { mtime = fs.statSync(dir).mtimeMs; } catch (_) {}
      if (mtime > newestMtime) { newest = dir; newestMtime = mtime; }
    }
  } catch (_) {}
  return newest;
}

function readSharedPoolBackupInfo(appDataDir, preferredDir, dbFileName) {
  const dir = resolveSharedPoolBackupDir(appDataDir, preferredDir, dbFileName);
  if (!dir) return { exists: false, dir: '', createdAt: null, files: [], bytes: 0 };
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (_) {}
  let bytes = 0;
  const files = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      files.push(entry.name);
      try { bytes += fs.statSync(path.join(dir, entry.name)).size; } catch (_) {}
    }
  } catch (_) {}
  return {
    exists: true,
    dir,
    createdAt: manifest && typeof manifest.createdAt === 'string' ? manifest.createdAt : null,
    files: manifest && Array.isArray(manifest.files) ? manifest.files : files,
    bytes,
    // 面板可据此提示这份备份是否来自 SQLite 自洽快照（真空快照才强一致）。
    dbSnapshot: manifest && typeof manifest.dbSnapshot === 'string' ? manifest.dbSnapshot : '',
  };
}

// 临时目录（备份 staging 与恢复 undo）名里带了 process.pid。GB 级库的备份或
// 慢盘恢复完全可能超过一分钟，只按 mtime 判断会把另一个请求正在写的目录删掉。
// 因此三条规则叠加，缺一不可：
//   1. 目录名带 pid 且进程仍存活 -> 跳过
//   2. 一分钟内的新目录 -> 跳过
//   3. 超过 24 小时 -> 一律清理（防 pid 复用导致永久残留）
const TEMP_PROTECT_MS = 60 * 1000;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function tempOwnerPid(name) {
  // 时间戳是 13 位毫秒数，pid 不会超过 9 位，据此区分两段数字。
  const match = /-(\d{1,9})-(\d{10,16})$/.exec(String(name || ''));
  return match ? Number(match[1]) : 0;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程存在但当前用户无权发信号，仍算存活。
    return !!(error && error.code === 'EPERM');
  }
}

function removeStaleSharedPoolTemps(appDataDir) {
  let entries;
  try { entries = fs.readdirSync(appDataDir, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.shared-pool-')) continue;
    const dir = path.join(appDataDir, entry.name);
    let age = 0;
    try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch (_) { continue; }
    if (age < TEMP_MAX_AGE_MS) {
      if (age < TEMP_PROTECT_MS) continue;
      if (isProcessAlive(tempOwnerPid(entry.name))) continue;
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

// 固定目录方案下只保留最新一份；旧时间戳目录在写入新备份后一并删除。
function removeLegacyBackupDirs(appDataDir, keepDir) {
  let entries;
  try { entries = fs.readdirSync(appDataDir, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !LEGACY_BACKUP_RE.test(entry.name)) continue;
    const dir = path.join(appDataDir, entry.name);
    if (path.resolve(dir) === path.resolve(keepDir)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

function sqlLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'binary');

function readSqliteHeader(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(SQLITE_HEADER.length);
    if (fs.readSync(fd, head, 0, head.length, 0) < head.length) return null;
    return head;
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function looksLikeSqlite(file) {
  const head = readSqliteHeader(file);
  return !!head && head.equals(SQLITE_HEADER);
}

function openSqliteReadOnly(file) {
  let sqlite = null;
  try { sqlite = require('node:sqlite'); } catch (_) { return null; }
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return null;
  try { return new sqlite.DatabaseSync(file, { readOnly: true }); } catch (_) { return null; }
}

// VACUUM INTO 在一个读事务内生成自包含快照：直接把运行中的主库、-wal、-shm
// 分三次 copyFileSync 会得到三个不同时间点的文件，可能包含「半条 WAL」，
// 备份打不开或恢复到不一致状态。失败（客户端持排他锁、主库损坏、node:sqlite
// 不可用）时由调用方回退到逐文件复制，并把实际模式写进 manifest。
//
// 两个必须注意的坑：
//   1. DatabaseSync(path) 在文件不存在时会「创建」一个 0 字节空库，VACUUM 随后
//      会对这个空库成功，得到一份内容为空却被标记为可信的备份。所以先校验
//      size（真实 workbuddy.db 不可能小于一个 page）。
//   2. 连接必须只读：读写连接在 close 时若为最后一个连接会 checkpoint 并删除
//      -wal，反而把要备份的边车吃掉。
function vacuumIntoSnapshot(sessionDbPath, targetPath) {
  let stat;
  try { stat = fs.statSync(sessionDbPath); } catch (_) { return false; }
  if (!stat.isFile() || stat.size < 512) return false;
  // VACUUM INTO 要求目标文件不存在。
  try { fs.rmSync(targetPath, { force: true }); } catch (_) { return false; }
  const db = openSqliteReadOnly(sessionDbPath);
  if (!db) return false;
  try {
    db.exec('PRAGMA busy_timeout = 8000');
    db.exec('VACUUM INTO ' + sqlLiteral(targetPath));
  } catch (_) {
    return false;
  } finally {
    try { db.close(); } catch (_) {}
  }
  // 只认「存在 + 有 SQLite 文件头」，不做全量 integrity_check（GB 级库要几十秒）。
  return looksLikeSqlite(targetPath);
}

// Windows 上杀软/索引器/资源管理器预览会短暂占用 -wal/-shm，rmSync 常抛 EBUSY。
// 重试三次可以避免整条恢复流程因此无谓地回滚。
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) {}
}

function removeFileWithRetry(file, attempts = 3) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.rmSync(file, { force: true });
      return;
    } catch (error) {
      if (attempt + 1 >= attempts) throw error;
      sleepSync(100);
    }
  }
}

// 备份库自身先过一遍 quick_check：半写/损坏的备份覆盖上去，比不恢复更糟。
// WorkBuddy 会话库始终是 SQLite；文件头缺失同样视为不可恢复，不能用占位文件覆盖现库。
function assertBackupDbUsable(backupDbPath) {
  if (!looksLikeSqlite(backupDbPath)) {
    throw Object.assign(
      new Error('共享池备份数据库缺少有效 SQLite 文件头，已停止恢复以免覆盖现有数据：' + backupDbPath),
      { code: 'EBADBACKUP', backupDir: path.dirname(backupDbPath), backupDbPath }
    );
  }
  const db = openSqliteReadOnly(backupDbPath);
  if (!db) {
    throw Object.assign(
      new Error('共享池备份数据库无法打开，已停止恢复以免覆盖现有数据：' + backupDbPath),
      { code: 'EBADBACKUP', backupDir: path.dirname(backupDbPath), backupDbPath }
    );
  }
  let verdict = '';
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    verdict = row ? String(Object.values(row)[0] == null ? '' : Object.values(row)[0]) : '';
  } catch (error) {
    verdict = 'error: ' + error.message;
  } finally {
    try { db.close(); } catch (_) {}
  }
  if (verdict.trim().toLowerCase() !== 'ok') {
    throw Object.assign(
      new Error('共享池备份数据库未通过完整性校验，已停止恢复以免覆盖现有数据：' + (verdict || '未知结果')),
      { code: 'EBADBACKUP', backupDir: path.dirname(backupDbPath), backupDbPath }
    );
  }
}

// ---- 恢复中断标记 ----
//
// 恢复流程会先用 undo 快照覆盖主库；若进程在覆盖过程中被强杀或断电，磁盘上
// 只剩「部分覆盖的主库 + 一份 undo 快照」。标记文件在覆盖前原子落盘，记录
// undo 目录与目标库，下次恢复开始前据此把旧库写回，避免用损坏库继续覆盖。
const RESTORE_MARKER_NAME = '.shared-pool-restore-inflight.json';
const RESTORE_UNDO_PREFIX = '.shared-restore-undo-';
const RESTORE_SIDECARS = ['-wal', '-shm', '-journal'];

function restoreMarkerPath(appDataDir) {
  return path.join(text(appDataDir), RESTORE_MARKER_NAME);
}

function writeRestoreMarker(appDataDir, marker) {
  const target = restoreMarkerPath(appDataDir);
  const temp = target + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(temp, JSON.stringify(marker, null, 2), { mode: 0o600 });
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
    throw error;
  }
}

function removeRestoreMarker(appDataDir) {
  try { fs.rmSync(restoreMarkerPath(appDataDir), { force: true }); } catch (_) {}
}

// 读取并规范化标记；不存在或内容不可解析时返回 null（无法定位 undo 目录）。
function readRestoreMarker(appDataDir) {
  const root = text(appDataDir);
  if (!root) return null;
  let raw;
  try {
    raw = fs.readFileSync(restoreMarkerPath(root), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const undoDir = text(parsed.undoDir);
  if (!undoDir) return null;
  return {
    undoDir,
    dbFileName: dbFileNameOf(parsed.dbFileName),
    sessionDbPath: text(parsed.sessionDbPath),
    startedAt: text(parsed.startedAt),
    pid: Number(parsed.pid) || 0,
  };
}

// 只有文件头不够：半写的主库同样带 SQLite 头，必须再过一遍 quick_check。
// 返回三态：usable=可用；locked=被客户端占用无法判断；两者都 false 视为损坏。
function inspectSqliteDb(file) {
  if (!looksLikeSqlite(file)) return { usable: false, locked: false };
  const db = openSqliteReadOnly(file);
  if (!db) return { usable: false, locked: false };
  let verdict = '';
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    verdict = row ? String(Object.values(row)[0] == null ? '' : Object.values(row)[0]) : '';
    return { usable: verdict.trim().toLowerCase() === 'ok', locked: false };
  } catch (error) {
    const message = String(error && error.message || error);
    // 库被官方客户端占用时不能把它当成损坏写回 undo，否则会覆盖正在使用的库。
    return { usable: false, locked: /database is locked|SQLITE_BUSY|busy/i.test(message) };
  } finally {
    try { db.close(); } catch (_) {}
  }
}

// 复制到同目录临时文件再 rename：写到一半崩溃时原目标与 undo 快照都还在。
function copyFileAtomic(source, target) {
  const temp = target + '.restore-recover-' + process.pid + '-' + Date.now();
  try {
    fs.copyFileSync(source, temp);
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
    throw error;
  }
}

// session-db.js 按真实 dbPath 复用只读连接。任何「整体替换库文件」的动作之前
// 都必须失效它：一是释放旧句柄（Windows 上旧句柄会让 copyFileSync 直接失败），
// 二是保证替换后的读取不会命中恢复前的旧数据。
function invalidateSessionDbReadCache(sessionDbPath) {
  const target = text(sessionDbPath);
  if (!target) return;
  try { invalidateReadCache(target); } catch (_) {}
}

function fsyncFileBestEffort(file) {
  if (!file) return;
  let fd = null;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (_) {
    try { fd = fs.openSync(file, 'r'); } catch (_) { return; }
  }
  try { fs.fsyncSync(fd); } catch (_) {}
  finally { try { fs.closeSync(fd); } catch (_) {} }
}

// 覆盖成功后必须先把主库与 sidecar 真正落盘，再做完整性校验：只写了页缓存就删
// undo 快照与标记，崩溃/断电后磁盘上只剩「半写主库 + 没有回滚点」。
function fsyncSessionDbFiles(sessionDbPath, sidecars) {
  fsyncFileBestEffort(sessionDbPath);
  for (const suffix of sidecars) {
    const file = sessionDbPath + suffix;
    if (!fs.existsSync(file)) continue;
    fsyncFileBestEffort(file);
  }
}

/**
 * 上次恢复没做完时的结构化结果：调用方据此把「不可继续」的原因返回接口层，
 * 而不是静默继续覆盖或抛一个「库不可读」把面板整页打成加载失败。
 * blocked=真正不能继续（另一个进程在恢复 / 官方客户端还占着库）。
 */
function restoreRecoveryResult(reason, marker, extra = {}) {
  const undoDir = text(marker && marker.undoDir);
  const sessionDbPath = text(marker && marker.sessionDbPath);
  const detail = reason === 'in-progress'
    ? '另一个进程仍在执行恢复'
    : reason === 'db-locked'
      ? '会话库仍被官方客户端占用'
      : 'undo 快照已不存在，无法判断上次覆盖进行到哪一步';
  return Object.assign({
    recovered: false,
    blocked: reason === 'in-progress' || reason === 'db-locked',
    reason,
    undoDir,
    dbFileName: marker ? dbFileNameOf(marker.dbFileName) : '',
    sessionDbPath,
    message: '上次共享池恢复没有完成（' + detail + '）',
  }, extra);
}

/**
 * 处理上次中断的恢复：标记与 undo 目录都存在时才动作。
 *
 * - 当前主库缺失或无效：把 undo 快照（主库 + 存在的 sidecar）写回原路径，
 *   成功后删除标记并返回 { recovered: true }。
 * - 当前主库有效：视为上次覆盖已完成，只删标记并返回 { recovered: false }。
 * - 无标记、undo 目录缺失，或标记属于仍在运行的进程：不做任何改动。
 *
 * 返回值必须能区分三种「上次恢复没做完」的状态，调用方才能把不可继续的原因
 * 返回接口层，而不是静默继续覆盖：
 *   reason='in-progress' 且 blocked=true —— 另一个进程还在恢复
 *   reason='db-locked'   且 blocked=true —— 官方客户端仍占着库
 *   reason='undo-missing' 且 blocked=false —— undo 快照已不存在，无从判断旧状态
 *
 * 任何失败都保留 undo 目录与标记（唯一恢复点），并抛出带路径的错误。
 */
function recoverInterruptedRestore(appDataDir) {
  const root = text(appDataDir);
  if (!root) return { recovered: false, reason: 'missing-app-data-dir', blocked: false };
  const marker = readRestoreMarker(root);
  if (!marker) return { recovered: false, reason: 'no-marker', blocked: false };
  // 标记属于仍在运行的另一个恢复流程时不能插手，否则会抢走它的 undo 快照。
  if (marker.pid && marker.pid !== process.pid && isProcessAlive(marker.pid)) {
    return restoreRecoveryResult('in-progress', marker);
  }
  const undoDir = path.resolve(marker.undoDir);
  const expectedParent = path.resolve(root);
  if (path.dirname(undoDir) !== expectedParent || !path.basename(undoDir).startsWith(RESTORE_UNDO_PREFIX)) {
    throw Object.assign(
      new Error('共享池恢复标记中的 undo 目录不合法，已停止自动恢复：' + marker.undoDir),
      { code: 'EBADRESTOREMARKER', undoDir }
    );
  }
  if (!fs.existsSync(undoDir)) return restoreRecoveryResult('undo-missing', marker, { undoDir });
  const dbFileName = marker.dbFileName;
  const sessionDbPath = marker.sessionDbPath;
  if (!sessionDbPath) {
    throw Object.assign(
      new Error('共享池恢复标记缺少目标会话库路径，已停止自动恢复'),
      { code: 'EBADRESTOREMARKER', undoDir }
    );
  }
  const undoDb = path.join(undoDir, dbFileName);
  try {
    const probe = inspectSqliteDb(sessionDbPath);
    if (probe.usable) {
      // 覆盖已经成功，只是没来得及清理标记。
      removeRestoreMarker(root);
      return { recovered: false, blocked: false, reason: 'db-valid', undoDir, dbFileName, sessionDbPath };
    }
    if (probe.locked) {
      // 官方客户端还占着库：保留标记与 undo，等下次恢复（客户端已关闭）再处理。
      return restoreRecoveryResult('db-locked', marker, { undoDir });
    }
    if (!fs.existsSync(undoDb)) {
      throw Object.assign(
        new Error('共享池恢复标记指向的 undo 快照缺少主库：' + undoDb),
        { code: 'EBADRESTOREMARKER', undoDir }
      );
    }
    // 马上要把 undo 快照写回主库：先失效只读连接缓存，旧句柄会让覆盖失败，
    // 也会让随后的查询继续读到覆盖前的数据。
    invalidateSessionDbReadCache(sessionDbPath);
    copyFileAtomic(undoDb, sessionDbPath);
    for (const suffix of RESTORE_SIDECARS) {
      const source = path.join(undoDir, dbFileName + suffix);
      const target = sessionDbPath + suffix;
      // 旧快照里没有的 sidecar 必须移除，否则残留 WAL 会套用到回滚后的主库。
      if (fs.existsSync(source)) copyFileAtomic(source, target);
      else removeFileWithRetry(target);
    }
    invalidateSessionDbReadCache(sessionDbPath);
    fsyncSessionDbFiles(sessionDbPath, RESTORE_SIDECARS.filter((suffix) => suffix !== '-journal'));
    if (!inspectSqliteDb(sessionDbPath).usable) {
      throw new Error('回滚后的会话库未通过完整性校验：' + sessionDbPath);
    }
  } catch (error) {
    error.undoDir = undoDir;
    error.message += '；undo 快照仍保留在 ' + undoDir + '，请勿删除';
    throw error;
  }
  removeRestoreMarker(root);
  try { fs.rmSync(undoDir, { recursive: true, force: true }); } catch (_) {}
  return { recovered: true, blocked: false, reason: 'recovered', undoDir, dbFileName, sessionDbPath };
}

// 备份运行中的 SQLite 主库、WAL/SHM 与 meta.json。备份目录固定为
// shared-pool-backup：重复开启时先完整写入临时目录，再原子替换旧备份，
// 因此磁盘上永远只有最新一份。调用方必须在修改任何会话数据之前完成备份。
function backupSharedPoolState(options = {}) {
  const appDataDir = text(options.appDataDir);
  const sessionDbPath = text(options.sessionDbPath);
  const metaPath = text(options.metaPath);
  if (!appDataDir || !sessionDbPath || !metaPath) throw new Error('缺少共享池备份参数');
  const dbFileName = dbFileNameOf(options.dbFileName);
  const now = options.now instanceof Date ? options.now : new Date();
  const backupDir = sharedPoolBackupDir(appDataDir);
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  removeStaleSharedPoolTemps(appDataDir);
  const tempDir = path.join(appDataDir, '.shared-pool-backup.tmp-' + process.pid + '-' + now.getTime());
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const copied = [];
  const ops = options.fsOps && typeof options.fsOps === 'object' ? options.fsOps : {};
  const renameSync = typeof ops.renameSync === 'function' ? ops.renameSync : fs.renameSync;
  const copyFileSync = typeof ops.copyFileSync === 'function' ? ops.copyFileSync : fs.copyFileSync;
  const vacuumInto = typeof options.vacuumInto === 'function' ? options.vacuumInto : vacuumIntoSnapshot;
  const copyOne = (file, targetName) => {
    copyFileSync(file, path.join(tempDir, targetName));
    if (!copied.includes(targetName)) copied.push(targetName);
  };
  const statSignature = (file) => {
    try { const stat = fs.statSync(file); return stat.size + ':' + stat.mtimeMs; } catch (_) { return ''; }
  };
  try {
    const walPath = sessionDbPath + '-wal';
    const walBefore = statSignature(walPath);
    let dbSnapshot = 'file-copy';
    let walCopied = false;
    if (vacuumInto(sessionDbPath, path.join(tempDir, dbFileName))) {
      dbSnapshot = 'vacuum-into';
      copied.push(dbFileName);
    } else {
      if (!fs.existsSync(sessionDbPath)) throw new Error('备份文件不存在: ' + path.basename(sessionDbPath));
      // 主库先落地；-wal 只在探测前后 stat 完全未变时才复制，否则可能把探测
      // 之后才 checkpoint 进主库的帧再叠加一次。-shm 一律不进备份：它是可重建
      // 缓存，与 -wal 不同步的 shm 是最大的损坏来源。
      copyOne(sessionDbPath, dbFileName);
      if (walBefore && statSignature(walPath) === walBefore) {
        copyOne(walPath, dbFileName + '-wal');
        walCopied = true;
      }
    }
    if (!fs.existsSync(metaPath)) throw new Error('备份文件不存在: ' + path.basename(metaPath));
    copyOne(metaPath, 'meta.json');
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify({
      createdAt: now.toISOString(),
      files: copied,
      // 记录这份备份是否来自 SQLite 自洽快照，便于事后判断它是否可信。
      dbSnapshot,
      walCopied,
      shmOmitted: true,
      consistent: dbSnapshot === 'vacuum-into',
      note: '始终只保留最新一份备份。恢复请使用 WorkDaddy 面板的「恢复备份」，它会先关闭 WorkBuddy，再用这些文件覆盖回原位置。',
    }, null, 2), { mode: 0o600 });
    const replaced = fs.existsSync(backupDir);
    let oldDir = '';
    if (replaced) {
      oldDir = legacyBackupName(appDataDir, now);
      try {
        renameSync(backupDir, oldDir);
      } catch (error) {
        // 旧备份移不开时绝不能删除：那可能是磁盘上唯一一份可恢复数据。
        throw Object.assign(
          new Error('无法替换旧备份（' + error.message + '），已保留原备份且未做任何改动'),
          { code: 'EBACKUPPRESERVE', oldBackupDir: backupDir }
        );
      }
    }
    const placeTempDir = () => {
      try {
        renameSync(tempDir, backupDir);
        return;
      } catch (error) {
        // Windows 上跨卷 rename 会抛 EXDEV（备份目录可能是指向别的盘的 junction）。
        // tempDir 是我们自己的临时目录，复制后删除是安全的。
        if (!error || error.code !== 'EXDEV') throw error;
        fs.cpSync(tempDir, backupDir, { recursive: true, errorOnExist: true, force: false });
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    };
    try {
      placeTempDir();
    } catch (error) {
      // 先把可能半途落位的 backupDir 清掉：EXDEV 分支的 cpSync 可能只复制了一部分，
      // 而 resolveSharedPoolBackupDir() 会优先返回这个名字，留下一份「看起来最新、
      // 实际损坏」的备份比没有备份更危险。旧备份已改名到 oldDir（或本来就不存在），
      // 所以这里只会是半成品；万一是个完好备份（并发场景）就不动它。
      try {
        if (replaced || !isBackupDirectory(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
      } catch (_) {}
      let restoreError = null;
      if (oldDir) {
        try { renameSync(oldDir, backupDir); } catch (renameError) { restoreError = renameError; }
      }
      if (restoreError) {
        // 新备份没落位、旧备份也改不回来时，旧备份仍完整地留在 oldDir，
        // 必须把路径告诉用户，不能静默吞掉这次失败。
        throw Object.assign(
          new Error('新备份未能落位（' + error.message + '），旧备份已保留在 ' + oldDir),
          { code: 'EBACKUPPRESERVE', oldBackupDir: oldDir }
        );
      }
      throw error;
    }
    if (oldDir) { try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch (_) {} }
    removeLegacyBackupDirs(appDataDir, backupDir);
    return { dir: backupDir, files: copied, replaced, dbSnapshot };
  } catch (error) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    if (!error.backupDir) error.backupDir = backupDir;
    throw error;
  }
}

// 用备份覆盖当前会话数据库。调用方必须保证 WorkBuddy 已退出；恢复前先把
// 当前库快照到临时目录，复制失败时回滚，避免恢复失败又丢掉现有数据。
// meta.json 不直接覆盖（其中包含账号列表），由调用方按需合并自动同步配置。
function restoreSharedPoolState(options = {}) {
  const appDataDir = text(options.appDataDir);
  const sessionDbPath = text(options.sessionDbPath);
  if (!appDataDir || !sessionDbPath) throw new Error('缺少共享池恢复参数');
  // 上一次恢复若在覆盖主库后崩溃，先按标记把旧库回滚好；否则本次会以
  // 「部分覆盖的库」作为 undo 快照，一旦失败两份数据都不可用。
  // 回滚不可能完成时（另一个进程还在恢复 / 官方客户端仍占着库）绝不能静默继续
  // 覆盖：把结构化原因抛给调用方，由接口层原样告诉面板，而不是伪装成库不可读。
  const interrupted = recoverInterruptedRestore(appDataDir);
  if (interrupted && interrupted.blocked) {
    throw Object.assign(new Error((interrupted.message || '上次共享池恢复没有完成') + '，已停止本次恢复'), {
      code: 'ERESTOREINTERRUPTED',
      reason: interrupted.reason,
      undoDir: interrupted.undoDir || '',
      sessionDbPath: interrupted.sessionDbPath || sessionDbPath,
      status: 409,
      restoreInterrupted: true,
      // 客户端占库是「等它退出后重试即可」，另一个进程在恢复则不是。
      retryable: interrupted.reason === 'db-locked',
    });
  }
  // undo-missing：undo 快照已经丢失，没有回滚点，但「恢复备份」本身就是用校验过的
  // 备份替换主库；阻断会让用户彻底没有出路。这里继续，但把原因结构化带回接口层。
  const interruptedRestore = interrupted && ['undo-missing', 'recovered'].includes(interrupted.reason)
    ? {
      reason: interrupted.reason,
      recovered: interrupted.recovered === true,
      undoDir: interrupted.undoDir || '',
      message: interrupted.message || '',
    }
    : null;
  const dbFileName = dbFileNameOf(options.dbFileName);
  const dir = text(options.backupDir) || resolveSharedPoolBackupDir(appDataDir, '', dbFileName);
  if (!dir || !isBackupDirectory(dir, dbFileName)) throw new Error('没有可用的共享池备份');
  // 恢复前先确认备份本身可用：一份损坏/半写的备份覆盖上去，比不恢复更糟。
  // 只对带 SQLite 文件头的备份做 quick_check（非 SQLite 或老格式备份跳过）。
  assertBackupDbUsable(path.join(dir, dbFileName));
  const now = options.now instanceof Date ? options.now : new Date();
  const ops = options.fsOps && typeof options.fsOps === 'object' ? options.fsOps : {};
  const copyFileSync = typeof ops.copyFileSync === 'function' ? ops.copyFileSync : fs.copyFileSync;
  // -journal 是热回滚日志，套用到恢复后的主库会把库回滚回旧状态，永远不能留。
  const sidecars = ['-wal', '-shm', '-journal'];
  // 目录名带 pid：清理逻辑据此判断这份 undo 快照是否属于仍在运行的恢复流程。
  // 前缀刻意不用 .shared-pool-：崩溃/回滚失败后 undo 快照是唯一恢复点，不能被
  // removeStaleSharedPoolTemps 当成普通临时目录清掉。
  const undoDir = path.join(appDataDir, '.shared-restore-undo-' + process.pid + '-' + now.getTime());
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  removeStaleSharedPoolTemps(appDataDir);
  fs.mkdirSync(undoDir, { recursive: true, mode: 0o700 });
  // 快照/覆盖都要读写主库：先失效只读连接缓存，避免旧句柄导致覆盖失败或读到旧数据。
  invalidateSessionDbReadCache(sessionDbPath);
  const undo = [];
  const snapshot = (file, name) => {
    if (!fs.existsSync(file)) return;
    copyFileSync(file, path.join(undoDir, name));
    undo.push(name);
  };
  // phase 标记 live 文件是否已被改写。快照阶段就失败时一行都没动，回滚分支
  // 绝不能执行「删除当前 sidecar」，否则会顺手删掉唯一一份活 WAL。
  let phase = 'snapshot';
  try {
    snapshot(sessionDbPath, dbFileName);
    for (const suffix of sidecars) snapshot(sessionDbPath + suffix, dbFileName + suffix);
    // undo 快照完整落盘后、覆盖主库之前写标记：崩溃时下次启动据此自动回滚。
    writeRestoreMarker(appDataDir, {
      undoDir,
      dbFileName,
      sessionDbPath,
      startedAt: now.toISOString(),
      pid: process.pid,
    });
    phase = 'overwrite';
    // 覆盖前再失效一次：快照阶段之后可能又有查询建立了新连接。
    invalidateSessionDbReadCache(sessionDbPath);
    copyFileSync(path.join(dir, dbFileName), sessionDbPath);
    for (const suffix of sidecars) {
      const source = path.join(dir, dbFileName + suffix);
      const target = sessionDbPath + suffix;
      // 备份里没有 WAL/SHM 时必须移除当前库的 sidecar，否则旧 WAL 会套用到恢复后的主库。
      if (suffix !== '-journal' && fs.existsSync(source)) copyFileSync(source, target);
      else removeFileWithRetry(target);
    }
    // 主库与 sidecar 都已换掉：缓存里的旧连接必须立刻失效。
    invalidateSessionDbReadCache(sessionDbPath);
  } catch (error) {
    let rollbackError = null;
    if (phase === 'overwrite') {
      try {
        if (undo.includes(dbFileName)) copyFileSync(path.join(undoDir, dbFileName), sessionDbPath);
        for (const suffix of sidecars) {
          const name = dbFileName + suffix;
          if (undo.includes(name)) copyFileSync(path.join(undoDir, name), sessionDbPath + suffix);
          else removeFileWithRetry(sessionDbPath + suffix);
        }
      } catch (rollback) {
        rollbackError = rollback;
      }
      // 回滚同样重写了主库与 sidecar：缓存必须失效，否则恢复失败的库还会被读到。
      invalidateSessionDbReadCache(sessionDbPath);
    }
    if (rollbackError) {
      // 覆盖失败 + 回滚失败：数据库处于部分覆盖状态，这份 undo 快照是唯一
      // 可用的恢复点，绝不能删；路径必须带回给调用方和日志。
      error.undoDir = undoDir;
      error.rollbackFailed = true;
      error.message += '；回滚也失败，当前库快照已保留在 ' + undoDir + '（' + rollbackError.message + '）';
      error.backupDir = dir;
      throw error;
    }
    // 回滚成功：数据库已恢复原状，标记与 undo 快照都可以安全清除。
    removeRestoreMarker(appDataDir);
    try { fs.rmSync(undoDir, { recursive: true, force: true }); } catch (_) {}
    error.backupDir = dir;
    throw error;
  }
  // 覆盖已经完成，但还不能删 undo 快照与标记：先把主库与 sidecar 真正落盘，
  // 再确认磁盘上的库可用。校验不过时必须保留 undo 与标记，让下次启动的
  // recoverInterruptedRestore() 能把覆盖前的库写回来。
  fsyncSessionDbFiles(sessionDbPath, sidecars.filter((suffix) => suffix !== '-journal'));
  invalidateSessionDbReadCache(sessionDbPath);
  const verdict = inspectSqliteDb(sessionDbPath);
  if (!verdict.usable) {
    throw Object.assign(
      new Error('恢复后的会话库未通过完整性校验（'
        + (verdict.locked ? '库仍被占用' : '数据损坏')
        + '），已保留 undo 快照与恢复标记：' + sessionDbPath),
      {
        code: 'ERESTOREINCOMPLETE',
        sessionDbPath,
        undoDir,
        backupDir: dir,
        // 被占用时关掉客户端重试即可；真损坏则只能人工介入。
        retryable: verdict.locked === true,
      }
    );
  }
  removeRestoreMarker(appDataDir);
  try { fs.rmSync(undoDir, { recursive: true, force: true }); } catch (_) {}
  let backupMeta = null;
  try { backupMeta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch (_) {}
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (_) {}
  const createdAt = manifest && typeof manifest.createdAt === 'string' ? manifest.createdAt : null;
  return {
    dir,
    createdAt,
    meta: backupMeta,
    // 从 manifest 回读实际文件列表：真空快照备份里没有 sidecar，写死的列表会骗人。
    files: manifest && Array.isArray(manifest.files) && manifest.files.length
      ? manifest.files.slice()
      : [dbFileName, ...sidecars.filter((suffix) => suffix !== '-journal').map((suffix) => dbFileName + suffix)],
    dbSnapshot: manifest && typeof manifest.dbSnapshot === 'string' ? manifest.dbSnapshot : '',
    // 上次中断的恢复是否影响了本次：null 表示没有未完成的恢复。
    interruptedRestore,
  };
}

// 恢复时只回填与共享池相关的配置：自动同步规则来自备份，共享池开关强制关闭。
// 账号列表、账号身份等字段保留当前值，避免恢复旧备份时把后来添加的账号一起回滚。
function mergeRestoredSharedPoolMeta(metaPath, backupMeta, patch = {}) {
  const target = text(metaPath);
  if (!target) throw new Error('缺少 meta.json 路径');
  let current = null;
  try { current = JSON.parse(fs.readFileSync(target, 'utf8')); } catch (_) {}
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
  const restoredAutoCopy = backupMeta && backupMeta.autoCopy;
  if (restoredAutoCopy && typeof restoredAutoCopy === 'object' && !Array.isArray(restoredAutoCopy)) {
    current.autoCopy = restoredAutoCopy;
  }
  const pool = current.sharedSessionPool && typeof current.sharedSessionPool === 'object' && !Array.isArray(current.sharedSessionPool)
    ? current.sharedSessionPool : {};
  current.sharedSessionPool = Object.assign({}, pool, patch || {});
  const tmp = target + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
  try { fs.chmodSync(target, 0o600); } catch (_) {}
  return current;
}

// 工作区分组键。三条约束缺一不可：
//   1. 只按真实项目路径。没有路径时不能退化成按名称：两个不同项目恰好同名
//      （例如都叫「文档整理」）会被合并，用户会看到其中一个工作区「消失」。
//   2. 路径大小写归一（仅 Windows）。
//   3. 同一路径还必须属于同一账号。共享池关闭时按路径跨账号合并，会把另一个
//      账号的工作区行删掉，那个账号的界面里就凭空少一个工作区。
function spaceGroupKey(projectPath, userId, isWindows) {
  const normalized = text(projectPath);
  if (!normalized) return '';
  return 'path:' + (isWindows ? normalized.toLowerCase() : normalized) +
    '|user:' + text(userId);
}

module.exports = {
  sessionSnapshotFingerprint,
  planSharedPoolDedupe,
  assertBackupDbUsable,
  backupSharedPoolState,
  restoreSharedPoolState,
  readRestoreMarker,
  recoverInterruptedRestore,
  mergeRestoredSharedPoolMeta,
  readSharedPoolBackupInfo,
  resolveSharedPoolBackupDir,
  sharedPoolBackupDir,
  spaceGroupKey,
};
