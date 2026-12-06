'use strict';

// 共享会话池的纯逻辑与备份工具。
//
// 池模式的核心是「单份数据 + 归属转移」：所有账号共用同一批物理会话，
// 切换账号时只改 sessions.user_id，不复制任何消息文件。首次开启前需要把
// 历史自动同步留下的同源副本合并成一份，否则同一个会话仍会占用多份磁盘。
//
// 本模块不做数据库写入，方便单元测试；真正的删除与迁移由 daemon 执行。

const fs = require('node:fs');
const path = require('node:path');

function text(value) {
  return value == null ? '' : String(value).trim();
}

function memberKey(uid, id) {
  return text(uid) + '\u0000' + text(id);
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
 * currentUid: 当前登录账号
 * keepSessionId: 用户当前打开的会话
 *
 * 返回：
 *   keep     — 每个多副本会话组保留的成员
 *   remove   — 需要删除数据库行与文件的成员
 *   branches — branchCopy 成员：保留文件，但从 lineage 中脱离
 *   detach   — remove + branches，交给 lib 一次性清理 lineage
 */
function planSharedPoolDedupe(options = {}) {
  const config = options.config || {};
  const rows = Array.isArray(options.rows) ? options.rows : [];
  const sessions = config.sessions && typeof config.sessions === 'object' ? config.sessions : {};
  const currentUid = text(options.currentUid);
  const keepSessionId = text(options.keepSessionId);
  const context = {
    currentUid,
    keepSessionId,
    sizeById: options.sizeById instanceof Map ? options.sizeById : new Map(),
    messageIds: options.messageIds instanceof Set ? options.messageIds : null,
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
    const canonical = pickCanonical(candidates, context);
    if (!canonical) continue;
    keep.push(canonical);
    for (const item of candidates) {
      if (item.id === canonical.id) continue;
      remove.push(item);
      detach.push(item);
    }
  }

  return { keep, remove, branches, detach, lineages: keep.length };
}

const BACKUP_DIR_NAME = 'shared-pool-backup';
// 旧版本按时间戳生成备份目录；新版本固定为单份备份，升级后顺带清理这些遗留目录。
const LEGACY_BACKUP_RE = /^shared-pool-backup-\d{8}-\d{6}(-\d+)?$/;

function isPathInside(parent, target) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isBackupDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory() &&
      fs.statSync(path.join(dir, 'workbuddy.db')).isFile() &&
      fs.statSync(path.join(dir, 'meta.json')).isFile();
  } catch (_) {
    return false;
  }
}

function sharedPoolBackupDir(appDataDir) {
  return path.join(text(appDataDir), BACKUP_DIR_NAME);
}

// 固定目录优先；升级前留下的时间戳目录仍可被识别，保证老用户开启着共享池时也能直接恢复。
function resolveSharedPoolBackupDir(appDataDir, preferredDir) {
  const root = text(appDataDir);
  if (!root) return '';
  const fixed = sharedPoolBackupDir(root);
  if (isBackupDirectory(fixed)) return fixed;
  const preferred = text(preferredDir);
  if (preferred && path.basename(preferred).startsWith('shared-pool-backup-') &&
      isPathInside(root, preferred) && isBackupDirectory(preferred)) {
    return preferred;
  }
  let newest = '';
  let newestMtime = -1;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !LEGACY_BACKUP_RE.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      if (!isBackupDirectory(dir)) continue;
      let mtime = 0;
      try { mtime = fs.statSync(dir).mtimeMs; } catch (_) {}
      if (mtime > newestMtime) { newest = dir; newestMtime = mtime; }
    }
  } catch (_) {}
  return newest;
}

function readSharedPoolBackupInfo(appDataDir, preferredDir) {
  const dir = resolveSharedPoolBackupDir(appDataDir, preferredDir);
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
  };
}

// 清理本模块的临时目录；保留最近一分钟的目录，避免误删并发请求正在写入的备份。
function removeStaleSharedPoolTemps(appDataDir) {
  let entries;
  try { entries = fs.readdirSync(appDataDir, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.shared-pool-')) continue;
    const dir = path.join(appDataDir, entry.name);
    let age = 0;
    try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch (_) { continue; }
    if (age < 60 * 1000) continue;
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

// 备份运行中的 SQLite 主库、WAL/SHM 与 meta.json。备份目录固定为
// shared-pool-backup：重复开启时先完整写入临时目录，再原子替换旧备份，
// 因此磁盘上永远只有最新一份。调用方必须在修改任何会话数据之前完成备份。
function backupSharedPoolState(options = {}) {
  const appDataDir = text(options.appDataDir);
  const sessionDbPath = text(options.sessionDbPath);
  const metaPath = text(options.metaPath);
  if (!appDataDir || !sessionDbPath || !metaPath) throw new Error('缺少共享池备份参数');
  const now = options.now instanceof Date ? options.now : new Date();
  const backupDir = sharedPoolBackupDir(appDataDir);
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  removeStaleSharedPoolTemps(appDataDir);
  const tempDir = path.join(appDataDir, '.shared-pool-backup.tmp-' + process.pid + '-' + now.getTime());
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const copied = [];
  const copy = (file, required) => {
    if (!file || !fs.existsSync(file)) {
      if (required) throw new Error('备份文件不存在: ' + path.basename(file || ''));
      return;
    }
    const target = path.join(tempDir, path.basename(file));
    fs.copyFileSync(file, target);
    copied.push(path.basename(file));
  };
  try {
    copy(sessionDbPath, true);
    // WAL/SHM 不是每个版本的 WorkBuddy 都会保留；存在时一并复制。
    copy(sessionDbPath + '-wal', false);
    copy(sessionDbPath + '-shm', false);
    copy(metaPath, true);
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify({
      createdAt: now.toISOString(),
      files: copied,
      note: '始终只保留最新一份备份。恢复请使用 WorkDaddy 面板的「恢复备份」，它会先关闭 WorkBuddy，再用这些文件覆盖回原位置。',
    }, null, 2), { mode: 0o600 });
    const replaced = fs.existsSync(backupDir);
    let oldDir = '';
    if (replaced) {
      oldDir = path.join(appDataDir, '.shared-pool-backup.old-' + now.getTime());
      try { fs.renameSync(backupDir, oldDir); }
      catch (_) { fs.rmSync(backupDir, { recursive: true, force: true }); oldDir = ''; }
    }
    try {
      fs.renameSync(tempDir, backupDir);
    } catch (error) {
      if (oldDir) { try { fs.renameSync(oldDir, backupDir); } catch (_) {} }
      throw error;
    }
    if (oldDir) { try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch (_) {} }
    removeLegacyBackupDirs(appDataDir, backupDir);
    return { dir: backupDir, files: copied, replaced };
  } catch (error) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    error.backupDir = backupDir;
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
  const dir = text(options.backupDir) || resolveSharedPoolBackupDir(appDataDir, '');
  if (!dir || !isBackupDirectory(dir)) throw new Error('没有可用的共享池备份');
  const now = options.now instanceof Date ? options.now : new Date();
  const sidecars = ['-wal', '-shm'];
  const undoDir = path.join(appDataDir, '.shared-pool-restore-undo-' + now.getTime());
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(undoDir, { recursive: true, mode: 0o700 });
  const undo = [];
  const snapshot = (file, name) => {
    if (!fs.existsSync(file)) return;
    fs.copyFileSync(file, path.join(undoDir, name));
    undo.push(name);
  };
  try {
    snapshot(sessionDbPath, 'workbuddy.db');
    for (const suffix of sidecars) snapshot(sessionDbPath + suffix, 'workbuddy.db' + suffix);
    fs.copyFileSync(path.join(dir, 'workbuddy.db'), sessionDbPath);
    for (const suffix of sidecars) {
      const source = path.join(dir, 'workbuddy.db' + suffix);
      const target = sessionDbPath + suffix;
      // 备份里没有 WAL/SHM 时必须移除当前库的 sidecar，否则旧 WAL 会套用到恢复后的主库。
      if (fs.existsSync(source)) fs.copyFileSync(source, target);
      else fs.rmSync(target, { force: true });
    }
  } catch (error) {
    try {
      if (undo.includes('workbuddy.db')) fs.copyFileSync(path.join(undoDir, 'workbuddy.db'), sessionDbPath);
      for (const suffix of sidecars) {
        const name = 'workbuddy.db' + suffix;
        if (undo.includes(name)) fs.copyFileSync(path.join(undoDir, name), sessionDbPath + suffix);
        else fs.rmSync(sessionDbPath + suffix, { force: true });
      }
    } catch (_) {}
    try { fs.rmSync(undoDir, { recursive: true, force: true }); } catch (_) {}
    error.backupDir = dir;
    throw error;
  }
  try { fs.rmSync(undoDir, { recursive: true, force: true }); } catch (_) {}
  let backupMeta = null;
  try { backupMeta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch (_) {}
  let createdAt = null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (manifest && typeof manifest.createdAt === 'string') createdAt = manifest.createdAt;
  } catch (_) {}
  return {
    dir,
    createdAt,
    meta: backupMeta,
    files: ['workbuddy.db', ...sidecars.map((suffix) => 'workbuddy.db' + suffix)],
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

module.exports = {
  planSharedPoolDedupe,
  backupSharedPoolState,
  restoreSharedPoolState,
  mergeRestoredSharedPoolMeta,
  readSharedPoolBackupInfo,
  resolveSharedPoolBackupDir,
  sharedPoolBackupDir,
};
