'use strict';

// Pure consistency audit for the multi-account auto-copy metadata. This module
// intentionally has no fs/database access so the rules can be unit-tested and
// reused from both the daemon and future maintenance tooling.
//
// config: { sessions, copies, sessionIndex }
//   sessions — lineageId -> { enabled, members: [{ uid, id }] }
//   copies   — JSON key [lineageId, targetUid] -> { targetId, ... }
// rows: [{ id, user_id, title, custom_title, updated_at }]
const MAX_ITEMS = 200;

function text(value) {
  return value == null ? '' : String(value).trim();
}

function lineageMembers(lineage) {
  return lineage && Array.isArray(lineage.members) ? lineage.members : [];
}

function parseMappingKey(key) {
  try {
    const parts = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 2) return null;
    const lineageId = text(parts[0]);
    const targetUid = text(parts[1]);
    if (!lineageId || !targetUid) return null;
    return { lineageId, targetUid };
  } catch (_) {
    return null;
  }
}

function auditAutoCopyConfig(config, rows) {
  const sessions = config && config.sessions && typeof config.sessions === 'object' ? config.sessions : {};
  const copies = config && config.copies && typeof config.copies === 'object' ? config.copies : {};
  const rowList = Array.isArray(rows) ? rows : [];

  const rowById = new Map();
  for (const row of rowList) {
    const id = text(row && row.id);
    if (id) rowById.set(id, row);
  }

  let memberCount = 0;
  let duplicateMemberCount = 0;
  let missingTargetCount = 0;
  let inconsistentMappingCount = 0;
  const duplicateMembers = [];
  const missingTargets = [];
  const inconsistentMappings = [];

  for (const lineageId of Object.keys(sessions)) {
    const members = lineageMembers(sessions[lineageId]);
    memberCount += members.length;
    const byUid = new Map();
    for (const member of members) {
      const uid = text(member && member.uid);
      const id = text(member && member.id);
      if (!uid || !id) continue;
      if (!byUid.has(uid)) byUid.set(uid, []);
      byUid.get(uid).push(member);
    }
    for (const [uid, group] of byUid) {
      if (group.length < 2) continue;
      duplicateMemberCount++;
      if (duplicateMembers.length >= MAX_ITEMS) continue;
      duplicateMembers.push({
        lineageId,
        uid,
        ids: group.map((member) => text(member.id)),
        members: group.map((member) => {
          const id = text(member.id);
          const row = rowById.get(id);
          return {
            id,
            title: row ? text(row.title) : '',
            customTitle: row ? text(row.custom_title) : '',
            updatedAt: row ? row.updated_at : '',
            exists: !!row,
          };
        }),
      });
    }
  }

  for (const key of Object.keys(copies)) {
    const mapping = copies[key];
    if (!mapping || typeof mapping !== 'object') continue;
    const targetId = text(mapping.targetId);
    if (!targetId) continue;
    const parsed = parseMappingKey(key);
    if (!parsed) continue;
    const { lineageId, targetUid } = parsed;
    const row = rowById.get(targetId);
    if (!row) {
      missingTargetCount++;
      if (missingTargets.length < MAX_ITEMS) missingTargets.push({ lineageId, targetUid, targetId });
      continue;
    }
    const members = lineageMembers(sessions[lineageId]);
    const isMember = members.some((member) => text(member && member.uid) === targetUid && text(member && member.id) === targetId);
    if (!isMember) {
      inconsistentMappingCount++;
      if (inconsistentMappings.length < MAX_ITEMS) {
        inconsistentMappings.push({ lineageId, targetUid, targetId, reason: 'mapping-target-not-member' });
      }
    }
  }

  return {
    counts: {
      lineages: Object.keys(sessions).length,
      members: memberCount,
      duplicateMembers: duplicateMemberCount,
      missingTargets: missingTargetCount,
      inconsistentMappings: inconsistentMappingCount,
    },
    duplicateMembers,
    missingTargets,
    inconsistentMappings,
  };
}

// Pure validation shared by the duplicate-merge API. Keeping it here lets the
// rule be unit-tested without opening the SQLite database or the HTTP layer.
function validateDuplicateMergeMembers(lineage, uid, keepId, removeId) {
  if (!lineage || typeof lineage !== 'object') {
    return { ok: false, status: 404, error: '会话组不存在' };
  }
  const memberUid = text(uid);
  const keep = text(keepId);
  const remove = text(removeId);
  if (!memberUid || !keep || !remove) {
    return { ok: false, status: 400, error: '缺少合并参数' };
  }
  if (keep === remove) {
    return { ok: false, status: 400, error: '保留与移除的会话不能相同' };
  }
  const members = lineageMembers(lineage);
  const isMember = (id) => members.some((member) => member
    && String(member.uid || '') === memberUid && String(member.id || '') === id);
  if (!isMember(keep) || !isMember(remove)) {
    return { ok: false, status: 400, error: '保留与移除的会话都必须是该会话组中同一账号的成员' };
  }
  return { ok: true };
}

module.exports = { auditAutoCopyConfig, validateDuplicateMergeMembers };
