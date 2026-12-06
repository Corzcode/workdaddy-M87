'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { auditAutoCopyConfig } = require('../auto-copy-audit.js');

function row(id, userId, title = '') {
  return { id, user_id: userId, title, custom_title: '', updated_at: '2026-01-01T00:00:00.000Z' };
}

test('一致配置不产生任何问题', () => {
  const config = {
    sessions: {
      'lineage-1': { enabled: true, members: [{ uid: 'u1', id: 's1' }, { uid: 'u2', id: 's2' }] },
    },
    copies: {
      '["lineage-1","u2"]': { targetId: 's2' },
    },
    sessionIndex: { u1: { s1: 'lineage-1' }, u2: { s2: 'lineage-1' } },
  };
  const rows = [row('s1', 'u1', '原会话'), row('s2', 'u2', '副本')];

  const report = auditAutoCopyConfig(config, rows);

  assert.deepEqual(report.counts, {
    lineages: 1,
    members: 2,
    duplicateMembers: 0,
    missingTargets: 0,
    inconsistentMappings: 0,
  });
  assert.deepEqual(report.duplicateMembers, []);
  assert.deepEqual(report.missingTargets, []);
  assert.deepEqual(report.inconsistentMappings, []);
});

test('mapping 目标会话在数据库中不存在时报告 missingTargets', () => {
  const config = {
    sessions: {
      'lineage-1': { enabled: true, members: [{ uid: 'u1', id: 's1' }] },
    },
    copies: {
      '["lineage-1","u2"]': { targetId: 'gone' },
    },
    sessionIndex: { u1: { s1: 'lineage-1' } },
  };
  const rows = [row('s1', 'u1')];

  const report = auditAutoCopyConfig(config, rows);

  assert.equal(report.counts.missingTargets, 1);
  assert.deepEqual(report.missingTargets, [{ lineageId: 'lineage-1', targetUid: 'u2', targetId: 'gone' }]);
  assert.deepEqual(report.inconsistentMappings, []);
});

test('同一 lineage 同一 uid 多个 member 时报告 duplicateMembers', () => {
  const config = {
    sessions: {
      'lineage-1': {
        enabled: true,
        members: [
          { uid: 'u1', id: 's1' },
          { uid: 'u1', id: 's1-copy' },
          { uid: 'u2', id: 's2' },
        ],
      },
    },
    copies: {},
    sessionIndex: { u1: { s1: 'lineage-1', 's1-copy': 'lineage-1' }, u2: { s2: 'lineage-1' } },
  };
  const rows = [row('s1', 'u1', '原会话'), row('s1-copy', 'u1', '重复副本'), row('s2', 'u2')];

  const report = auditAutoCopyConfig(config, rows);

  assert.equal(report.counts.duplicateMembers, 1);
  assert.equal(report.counts.members, 3);
  assert.equal(report.duplicateMembers.length, 1);
  const group = report.duplicateMembers[0];
  assert.equal(group.lineageId, 'lineage-1');
  assert.equal(group.uid, 'u1');
  assert.deepEqual(group.ids, ['s1', 's1-copy']);
  assert.deepEqual(group.members.map((item) => item.id), ['s1', 's1-copy']);
  assert.equal(group.members[0].title, '原会话');
  assert.equal(group.members[0].exists, true);
  assert.equal(group.members[1].exists, true);
});

test('mapping 目标不是该 lineage 成员时报告 inconsistentMappings', () => {
  const config = {
    sessions: {
      'lineage-1': { enabled: true, members: [{ uid: 'u1', id: 's1' }] },
      'lineage-2': { enabled: true, members: [{ uid: 'u2', id: 's2' }] },
    },
    copies: {
      '["lineage-1","u2"]': { targetId: 's2' },
    },
    sessionIndex: { u1: { s1: 'lineage-1' }, u2: { s2: 'lineage-2' } },
  };
  const rows = [row('s1', 'u1'), row('s2', 'u2')];

  const report = auditAutoCopyConfig(config, rows);

  assert.equal(report.counts.inconsistentMappings, 1);
  assert.deepEqual(report.inconsistentMappings, [{
    lineageId: 'lineage-1',
    targetUid: 'u2',
    targetId: 's2',
    reason: 'mapping-target-not-member',
  }]);
  assert.deepEqual(report.missingTargets, []);
});
