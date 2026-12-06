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

function timestampForDirectory(date) {
  const d = date instanceof Date ? date : new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

// 备份运行中的 SQLite 主库、WAL/SHM 与 meta.json。返回备份目录，
// 调用方必须在修改任何会话数据之前完成备份；任一必需文件复制失败时抛错。
function backupSharedPoolState(options = {}) {
  const appDataDir = text(options.appDataDir);
  const sessionDbPath = text(options.sessionDbPath);
  const metaPath = text(options.metaPath);
  if (!appDataDir || !sessionDbPath || !metaPath) throw new Error('缺少共享池备份参数');
  const now = options.now instanceof Date ? options.now : new Date();
  const base = 'shared-pool-backup-' + timestampForDirectory(now);
  let backupDir = path.join(appDataDir, base);
  let suffix = 1;
  while (fs.existsSync(backupDir)) {
    backupDir = path.join(appDataDir, base + '-' + suffix);
    suffix += 1;
  }
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const copied = [];
  const copy = (file, required) => {
    if (!file || !fs.existsSync(file)) {
      if (required) throw new Error('备份文件不存在: ' + path.basename(file || ''));
      return;
    }
    const target = path.join(backupDir, path.basename(file));
    fs.copyFileSync(file, target);
    copied.push(path.basename(file));
  };
  try {
    copy(sessionDbPath, true);
    // WAL/SHM 不是每个版本的 WorkBuddy 都会保留；存在时一并复制。
    copy(sessionDbPath + '-wal', false);
    copy(sessionDbPath + '-shm', false);
    copy(metaPath, true);
    fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify({
      createdAt: now.toISOString(),
      files: copied,
      note: '关闭 WorkBuddy 后，用这些文件覆盖回原位置即可恢复开启共享池前的状态。',
    }, null, 2), { mode: 0o600 });
  } catch (error) {
    // 失败时保留已复制的文件，便于人工排查；错误信息带上目录。
    error.backupDir = backupDir;
    throw error;
  }
  return { dir: backupDir, files: copied };
}

module.exports = {
  planSharedPoolDedupe,
  backupSharedPoolState,
  timestampForDirectory,
};
