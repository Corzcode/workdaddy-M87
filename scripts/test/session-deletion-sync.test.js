'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../lib.js');

// 会话在不同账号里是同一段历史的不同物理副本（lineage）。官方客户端删除只写
// sessions.deleted_at，不经过 WorkDaddy 的删除接口；如果这次删除没有登记成
// 「该账号已删除」，下一次切号的全量同步会把另一个账号里的副本复制回来，
// 于是删掉的对话复活、切回来再同步一次，甚至报同步冲突。
function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-deletion-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2,
      allSessions: true,
      sessions: {
        'lineage-shared': {
          enabled: true,
          createdAt: 1,
          members: [
            { uid: 'uid-a', id: 'sess-a' },
            { uid: 'uid-b', id: 'sess-b' },
          ],
        },
      },
      sessionIndex: {
        'uid-a': { 'sess-a': 'lineage-shared' },
        'uid-b': { 'sess-b': 'lineage-shared' },
      },
      workspaces: {},
      copies: {},
    },
  }, null, 2));
  return root;
}

function readLineage(dataDir, lineageId = 'lineage-shared') {
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8'));
  return meta.autoCopy.sessions[lineageId];
}

test('官方删除登记后，目标账号不会再被自动复制回来', (t) => {
  const dataDir = temporaryDataDir(t);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);

  const recorded = lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.equal(recorded, 1);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  // 另一个账号没有删除过，仍然可以接收/发送更新。
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), false);
  // 同源关系必须保留：排除只挡住「复制回该账号」，不拆散 lineage。
  assert.equal(readLineage(dataDir).members.length, 2);
});

test('重复登记是幂等的，不会重复写排除', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.deepEqual(readLineage(dataDir).excludedUids, ['uid-a']);
});

test('恢复会话会解除该账号的删除排除', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);

  const cleared = lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }]);
  assert.equal(cleared, 1);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
});

test('恢复只解除本账号，其他账号的排除保持原样', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ], { preserveMembers: true });
  assert.deepEqual(readLineage(dataDir).excludedUids.sort(), ['uid-a', 'uid-b']);

  lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-b', user_id: 'uid-b' }]);
  assert.deepEqual(readLineage(dataDir).excludedUids, ['uid-a']);
});

test('没有同源关系的会话不写任何排除记录', (t) => {
  const dataDir = temporaryDataDir(t);
  const cleared = lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'unrelated', user_id: 'uid-a' }]);
  assert.equal(cleared, 0);
  assert.equal(readLineage(dataDir).excludedUids, undefined);
});

test('删除是唯一的同步语义：面板删除只接受 lineage 范围，官方删除在计划前级联', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  // 计划入口必须先级联：否则同一次切号就会把已删除会话复制回来。
  const wrapper = daemon.match(/async function buildAutoCopyPlan\([^)]*\) \{\n([\s\S]*?)\n\}/);
  assert.ok(wrapper, 'buildAutoCopyPlan 包装函数必须存在');
  assert.match(wrapper[1], /await reconcileOfficialSessionDeletions\(\);/);
  assert.match(wrapper[1], /buildAutoCopyPlanInner/);
  // 官方删除 → 真正删除同源副本（不是只登记排除）。
  const reconcile = daemon.match(/async function reconcileOfficialSessionDeletions\(\) \{[\s\S]*?\n\}/);
  assert.ok(reconcile, 'reconcileOfficialSessionDeletions 必须存在');
  assert.match(reconcile[0], /deleted_at IS NOT NULL/);
  assert.match(reconcile[0], /deleteSessionCopies\(/);
  assert.match(reconcile[0], /preserveMembers: true/);
  assert.match(reconcile[0], /lineageWide: true/);
  // 计划循环里按 lineage 跳过已排除的目标账号，不能依赖 worker 兜底。
  assert.match(daemon, /targetExcludedLineages\.has\(String\(lineageId\)\)\) continue;/);
  // 删除接口只保留 lineage：旧 UI 传来的 selected 直接拒绝，不再有「只删本账号」。
  const endpoint = daemon.match(/p === '\/api\/sessions\/delete'[\s\S]*?return json\(res, 200, \{ ok: true, deleted/);
  assert.ok(endpoint, '删除接口必须存在');
  assert.match(endpoint[0], /body\.scope !== 'lineage'/);
  assert.doesNotMatch(endpoint[0], /'selected'/);
  assert.match(endpoint[0], /collectLineageMembersForDelete\(DATA_DIR, ids\)/);
  assert.match(endpoint[0], /await deleteSessionCopies\(matchedIds, matchedRows\)/);
  // 恢复按 lineage 解除排除，恢复出来的会话重新参与所有账号的同步。
  const restore = daemon.match(/p === '\/api\/sessions\/restore'[\s\S]*?clearAutoCopyDeletionExclusions\(DATA_DIR, before, \{ lineageWide: true \}\)/);
  assert.ok(restore, '恢复接口必须按 lineage 解除同步排除');
});

// 把 /api/sessions/purge-deleted 的处理器原样放进沙箱，配合真实 lib 的 lineage
// 展开与删除登记，验证账号校验、跨账号级联与 allAccounts 显式放行。
function purgeSandbox(dataDir, overrides = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf("if (req.method === 'POST' && p === '/api/sessions/purge-deleted') {");
  const end = source.indexOf("\n  }\n  // 恢复会话", start);
  assert.ok(start > 0 && end > start, 'purge-deleted 处理器必须可定位');
  const block = source.slice(start, end + 4);
  const db = { softDeleted: [], live: [] };
  const runs = [];
  const responses = [];
  const logs = [];
  const sandbox = {
    DATA_DIR: dataDir,
    db,
    runs,
    responses,
    logs,
    log: (line) => logs.push(line),
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,128}$/.test(String(id || '')),
    assertSessionAccountIdentity: (uid) => {
      if (String(uid || '') === 'uid-amb') {
        const error = new Error('无法可靠区分会话归属');
        error.code = 'WBS_AMBIGUOUS_SESSION_ACCOUNT';
        throw error;
      }
      return uid;
    },
    assertAccountSwitchIdle: async () => () => {},
    sqliteQuery: async (sql, params) => {
      if (sql.includes('deleted_at IS NOT NULL')) {
        const list = db.softDeleted.slice();
        if (sql.includes('user_id = ?')) return list.filter((row) => row.user_id === params[0]);
        return list;
      }
      if (sql.includes('id IN (')) {
        const wanted = new Set(params || []);
        return db.softDeleted.concat(db.live).filter((row) => wanted.has(row.id));
      }
      return [];
    },
    sqliteRun: async (sql, params) => {
      runs.push({ sql, params });
      if (sql.includes('DELETE FROM sessions')) {
        const wanted = new Set(params || []);
        db.softDeleted = db.softDeleted.filter((row) => !wanted.has(row.id));
        db.live = db.live.filter((row) => !wanted.has(row.id));
      }
    },
    codeBuddyFiles: null,
    deleteSessionFiles: () => 0,
    invalidateSessionSize: () => {},
    refreshWorkBuddySessionList: async () => {},
    SESSION_SEARCH: { initialize: async () => {}, removeSession: () => {} },
    currentAccount: () => ({ uid: 'uid-a' }),
    collectLineageMembersForDelete: lib.collectLineageMembersForDelete,
    recordSessionDeletion: lib.recordSessionDeletion,
    json: (res, code, obj) => { responses.push({ code, obj }); res.code = code; res.body = obj; },
  };
  Object.assign(sandbox, overrides);
  vm.createContext(sandbox);
  vm.runInContext(
    'this.handlePurge = function (req, res, p, readBody) {' + block + '\n};',
    sandbox
  );
  return sandbox;
}

function runPurge(sandbox, body) {
  const res = {};
  return sandbox.handlePurge(
    { method: 'POST' },
    res,
    '/api/sessions/purge-deleted',
    async () => body
  ).then(() => sandbox.responses[sandbox.responses.length - 1]);
}

test('清理已删除：账号未知时默认拒绝，必须显式 allAccounts', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];

  const refused = await runPurge(sandbox, {});
  assert.equal(refused.code, 409);
  assert.match(refused.obj.error, /账号未识别，请先登录或显式选择全部账号/);
  assert.equal(sandbox.runs.length, 0, '拒绝时不能删除任何行');

  const allowed = await runPurge(sandbox, { allAccounts: true });
  assert.equal(allowed.code, 200);
  assert.equal(allowed.obj.purged, 1);
});

test('清理已删除：跨账号 lineage 副本一起清除，并给所有成员写排除', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];
  // 账号 B 的副本是活行，但清理即同步，必须一起删除。
  sandbox.db.live = [{ id: 'sess-b', user_id: 'uid-b' }];

  const result = await runPurge(sandbox, { uid: 'uid-a' });
  assert.equal(result.code, 200);
  assert.equal(result.obj.purged, 2);
  assert.equal(result.obj.cascaded, 1);
  assert.deepEqual(sandbox.db.live, [], '其它账号的活副本必须被清掉');
  assert.equal(sandbox.db.softDeleted.length, 0);

  // 清理后切号不复活：两个账号都在排除名单里。
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), true);
  // 恢复入口仍然可用：同源成员关系没有被删除。
  assert.equal(readLineage(dataDir).members.length, 2);
});

test('清理已删除：账号归属有歧义时返回 409 且不删除', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-amb' }];

  const result = await runPurge(sandbox, { allAccounts: true });
  assert.equal(result.code, 409);
  assert.match(result.obj.error, /无法可靠区分会话归属/);
  assert.equal(sandbox.runs.length, 0);
});

test('清理已删除：空 user_id 行计入 skipped，截断时给出 hasMore', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir, {
    collectLineageMembersForDelete: (dir, ids) => ids.map((id) => ({ uid: '', id })),
    recordSessionDeletion: () => 0,
  });
  sandbox.db.softDeleted = [
    { id: 'sess-empty', user_id: '' },
    { id: 'sess-blank', user_id: '   ' },
    { id: 'sess-ok', user_id: 'uid-a' },
  ];
  const result = await runPurge(sandbox, { allAccounts: true });
  assert.equal(result.code, 200);
  assert.equal(result.obj.skipped, 2, '空 user_id 不能静默丢弃，必须计入 skipped');
  assert.equal(result.obj.hasMore, false);
  assert.equal(result.obj.purged, 1);
  assert.match(sandbox.logs.join('\n'), /skipped=2 hasMore=false/);

  // 超过 5000 行时只处理 5000 行，并明确告知还有剩余。
  const many = purgeSandbox(temporaryDataDir(t), {
    collectLineageMembersForDelete: (dir, ids) => ids.map((id) => ({ uid: '', id })),
    recordSessionDeletion: () => 0,
  });
  many.db.softDeleted = Array.from({ length: 5001 }, (_, index) => ({ id: 'sess-' + index, user_id: 'uid-a' }));
  const truncated = await runPurge(many, { uid: 'uid-a' });
  assert.equal(truncated.code, 200);
  assert.equal(truncated.obj.hasMore, true, 'LIMIT 截断必须让调用方知道还有剩余');
  assert.equal(truncated.obj.skipped, 0);
  assert.equal(truncated.obj.purged, 5000);
  assert.match(many.logs.join('\n'), /hasMore=true/);
});

test('显式清理选项会把 lineage 全部成员写进排除，其它调用方语义不变', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], {
    preserveMembers: true,
    excludeLineageMembers: true,
  });
  assert.deepEqual(readLineage(dataDir).excludedUids.sort(), ['uid-a', 'uid-b']);

  const otherDir = temporaryDataDir(t);
  lib.recordSessionDeletion(otherDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.deepEqual(readLineage(otherDir).excludedUids, ['uid-a'], '普通删除仍只排除本行账号');
});

test('恢复可以按 lineage 一次解除全部账号的排除', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ], { preserveMembers: true });
  assert.deepEqual(readLineage(dataDir).excludedUids.sort(), ['uid-a', 'uid-b']);
  const cleared = lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-b', user_id: 'uid-b' }], { lineageWide: true });
  assert.equal(cleared, 1);
  assert.deepEqual(readLineage(dataDir).excludedUids, []);
});

// 面板删除（deleteSessionCopies）会真正删掉会话行，所以登记排除之后还要把成员表与
// sessionIndex 一起摘掉。审查 F1：只要索引被清空，恢复就再也找不到这条 lineage，
// 排除永远解不掉，后续同步也不会再生成副本——恢复变成假成功。删除必须留下墓碑，
// 恢复才能据它按 lineage 解除排除。这里按 daemon 的真实调用顺序复现整条链路。
function panelDelete(dataDir, rows) {
  lib.recordSessionDeletion(dataDir, rows, { preserveMembers: true });
  lib.recordSessionDeletion(dataDir, rows);
}

test('面板删除后恢复仍能按 lineage 解除排除，并重新参与同步', (t) => {
  const dataDir = temporaryDataDir(t);
  panelDelete(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ]);

  // 删除完成：索引与成员都摘掉了，排除仍然有效（挡住下一次全量同步）。
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-a', 'sess-a').lineageId, null);
  assert.deepEqual(readLineage(dataDir).members, []);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), true);
  // 旧的恢复通道在索引清空后确实找不到 lineage：这就是被锁死的根因。
  assert.equal(
    lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { lineageWide: true }),
    0
  );

  const released = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  assert.equal(released.released, true);
  assert.equal(released.lineageId, 'lineage-shared');
  assert.deepEqual(released.members, [{ uid: 'uid-a', id: 'sess-a' }]);
  // 排除解除 + 会话重新挂回 lineage，下一次同步才能为其它账号重新生成副本。
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), false);
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-a', 'sess-a').lineageId, 'lineage-shared');
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').sessionIds, ['sess-a']);
  assert.equal(readLineage(dataDir).enabled, true);
  assert.equal(readLineage(dataDir).deletedMembers, undefined, '解除后墓碑必须清理');
  // 同源展开重新可见：恢复后被删除范围不再丢失。
  assert.deepEqual(
    lib.collectLineageMembersForDelete(dataDir, ['sess-a']).map((member) => member.id),
    ['sess-a']
  );
});

test('恢复解除是幂等的：重复调用不再改写元数据', (t) => {
  const dataDir = temporaryDataDir(t);
  panelDelete(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ]);
  const first = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  const metaFile = path.join(dataDir, 'meta.json');
  const before = fs.readFileSync(metaFile, 'utf8');
  const second = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  assert.deepEqual(second, first, '重复调用结果必须稳定');
  assert.equal(fs.readFileSync(metaFile, 'utf8'), before, '已解除时不应再次写盘');
});

test('恢复任一账号的副本都会解除整条 lineage 的排除', (t) => {
  const dataDir = temporaryDataDir(t);
  panelDelete(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ]);
  const released = lib.releaseSessionDeletionLineage(dataDir, 'uid-b', 'sess-b');
  assert.equal(released.released, true);
  assert.deepEqual(released.members, [{ uid: 'uid-b', id: 'sess-b' }]);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-b', 'sess-b').lineageId, 'lineage-shared');
});

test('没有对应 lineage 或账号不匹配时不释放任何东西', (t) => {
  const dataDir = temporaryDataDir(t);
  assert.deepEqual(lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-missing'), {
    released: false, lineageId: null, members: [],
  });

  panelDelete(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }]);
  // 归属必须由 uid + id 证明，不能凭 id 猜测（缺 lineage 映射时尤其如此）。
  assert.deepEqual(lib.releaseSessionDeletionLineage(dataDir, 'uid-z', 'sess-a'), {
    released: false, lineageId: null, members: [],
  });
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true, '不匹配时排除必须原样保留');
  assert.deepEqual(lib.releaseSessionDeletionLineage(dataDir, '', ''), {
    released: false, lineageId: null, members: [],
  });
});

// 把 daemon 里的核对函数原样放进沙箱跑一遍：只替换 SQLite、元数据读写与删除核心，
// 校验「哪些账号的副本会被真正删掉、哪些会被当成恢复而解除排除」的真实判断。
function reconcileSandbox() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('async function reconcileOfficialSessionDeletions() {');
  const end = source.indexOf('\n// Thin wrapper', start);
  assert.ok(start !== -1 && end !== -1, 'reconcileOfficialSessionDeletions 必须可从源码中定位');
  const sandbox = {
    DATA_DIR: 'sandbox-data',
    log: () => {},
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    sharedSessionPoolEnabled: () => false,
    deletedIds: [],
    recorded: [],
    cleared: [],
    ran: [],
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.reconcile = reconcileOfficialSessionDeletions;', sandbox);
  return sandbox;
}

test('官方删除会把其他账号的活副本一起删掉，并给每个账号登记排除', async () => {
  const sandbox = reconcileSandbox();
  const lineage = {
    enabled: true,
    members: [
      { uid: 'uid-a', id: 'sess-a' },
      { uid: 'uid-b', id: 'sess-b' },
      { uid: 'uid-c', id: 'sess-c' },
    ],
    excludedUids: [],
  };
  const config = {
    allSessions: true,
    sessions: { 'lineage-shared': lineage },
    sessionIndex: {
      'uid-a': { 'sess-a': 'lineage-shared' },
      'uid-b': { 'sess-b': 'lineage-shared' },
      'uid-c': { 'sess-c': 'lineage-shared' },
    },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  // uid-c 的副本在官方客户端也被软删过：只删「仍然活着」的两份，软删行留给官方回收。
  sandbox.sqliteQuery = async (sql, params) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [{ id: 'sess-a', user_id: 'uid-a' }];
    if (sql.includes('deleted_at IS NULL')) {
      return (params || []).filter((id) => id === 'sess-b' || id === 'sess-c')
        .map((id) => ({ id, user_id: id === 'sess-b' ? 'uid-b' : 'uid-c' }))
        .filter((row) => row.id !== 'sess-c');
    }
    return [];
  };
  sandbox.deleteSessionCopies = async (ids, rows) => {
    sandbox.deletedIds.push(...ids);
    sandbox.deletedRows = rows;
    return { deleted: ids.length, filesRemoved: 0, rulesRemoved: 0 };
  };
  sandbox.recordSessionDeletion = (dataDir, rows) => {
    sandbox.recorded.push(...rows);
    for (const row of rows) lineage.excludedUids = Array.from(new Set([...lineage.excludedUids, row.user_id]));
    return rows.length;
  };
  sandbox.clearAutoCopyDeletionExclusions = () => { throw new Error('没有恢复，不应解除'); };

  const result = await sandbox.reconcile();
  assert.deepEqual(sandbox.deletedIds, ['sess-b']);
  assert.equal(result.deleted, 1);
  // 触发删除的账号和另一个账号都要登记排除，否则会被重新复制回来。
  assert.deepEqual(lineage.excludedUids.sort(), ['uid-a', 'uid-b', 'uid-c']);
  assert.equal(result.cleared, 0);
});

test('某个账号恢复了会话，按 lineage 解除全部排除', async () => {
  const sandbox = reconcileSandbox();
  const lineage = {
    enabled: true,
    members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
    excludedUids: ['uid-a', 'uid-b'],
  };
  const config = {
    allSessions: true,
    sessions: { 'lineage-shared': lineage },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  sandbox.sqliteQuery = async (sql) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [];
    return [{ id: 'sess-a', user_id: 'uid-a' }];
  };
  sandbox.deleteSessionCopies = async () => { throw new Error('没有新的删除，不应级联'); };
  sandbox.recordSessionDeletion = () => { throw new Error('没有新的删除，不应登记'); };
  sandbox.clearAutoCopyDeletionExclusions = (dataDir, rows, options) => {
    sandbox.cleared.push({ rows, options });
    return rows.length;
  };

  const result = await sandbox.reconcile();
  assert.equal(result.cleared, 1);
  // 沙箱是另一个 realm，数组要转换后才能深比较。
  assert.deepEqual(Array.from(sandbox.cleared[0].rows, (row) => row.id), ['sess-a']);
  assert.equal(sandbox.cleared[0].options.lineageWide, true);
});

test('已登记排除的副本重新出现视为手动恢复：不再次级联删除，并解除删除标记', async () => {
  const sandbox = reconcileSandbox();
  const config = {
    allSessions: true,
    sessions: {
      'lineage-shared': {
        enabled: true,
        members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
        excludedUids: ['uid-a', 'uid-b'],
      },
    },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  sandbox.sqliteQuery = async (sql) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [{ id: 'sess-a', user_id: 'uid-a' }];
    // uid-b 的副本被用户手动恢复：仍是活行，且账号在排除名单里。
    return [{ id: 'sess-b', user_id: 'uid-b' }];
  };
  sandbox.sqliteRun = async (sql, params) => { sandbox.ran.push({ sql, params }); };
  sandbox.deleteSessionCopies = async () => { throw new Error('已恢复的副本不能再被硬删'); };
  sandbox.recordSessionDeletion = () => { throw new Error('已登记过，不应重复写盘'); };
  sandbox.clearAutoCopyDeletionExclusions = (dataDir, rows, options) => {
    sandbox.cleared.push({ rows, options });
    return rows.length;
  };

  const result = await sandbox.reconcile();
  assert.equal(result.deleted, 0, '手动恢复的副本不能被下一次核对再次删除');
  assert.equal(result.cleared, 1);
  assert.deepEqual(Array.from(sandbox.cleared[0].rows, (row) => row.id), ['sess-b']);
  assert.equal(sandbox.cleared[0].options.lineageWide, true);
  // 触发账号的软删行也要同步恢复，否则下一次核对仍会按官方删除级联。
  assert.match(sandbox.ran[0].sql, /UPDATE sessions SET deleted_at = NULL/);
  assert.deepEqual(Array.from(sandbox.ran[0].params.slice(1)).sort(), ['sess-a', 'sess-b']);
});

// 面板侧：删除与新增同为「同步」语义，因此不再有「只删本账号 / 删除所有账号同步
// 副本」两个选项，批量栏只保留一个删除按钮，弹窗固定按 lineage 预览并二次确认。
test('面板删除只剩一种语义：同步删除所有账号的副本，且必须两级确认', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(inject, /wbs-sess-delete-all/, '不应再保留「删除所有账号同步副本」按钮');
  assert.doesNotMatch(inject, /删除所有账号同步副本/, '不应再保留该按钮的文案/i18n');
  assert.doesNotMatch(inject, /openDeleteModal\(ids, true\)/, '删除入口不应再区分「所有账号」开关');
  const modal = inject.match(/function openDeleteModal\(ids\) \{[\s\S]*?function selectedSessIds\(\)/);
  assert.ok(modal, '删除弹窗实现必须可定位');
  const source = modal[0];
  // 预览与提交都必须带 lineage 范围。
  assert.equal((source.match(/scope: 'lineage'/g) || []).length, 2, '预览与提交都要按 lineage');
  // 第一级：只核对范围并写明账号数，按钮是「继续确认」。
  assert.match(source, /涉及 ' \+ previewAccounts \+ ' 个账号/, '第一级必须显示受影响账号数');
  assert.match(source, /包含所选会话及其所有已关联副本，删除无法撤销。/);
  assert.match(source, /okBtn\.textContent = tr\('继续确认'\)/);
  // 第二级：单独的后果说明 + 红色危险按钮 + 冷却，不能连点跳过。
  assert.match(source, /function showFinalWarning\(\)/, '必须有独立的第二级提示');
  assert.match(source, /if \(!confirmed\) \{ showFinalWarning\(\); return; \}/, '第一次点击只能进第二级');
  assert.match(source, /删除后无法恢复。/);
  assert.match(source, /其它账号里的同源会话、消息文件和本地缓存会一起删除，之后的同步也不会重新生成。/);
  assert.match(source, /如果还要保留其中任一会话，请点取消。/);
  assert.match(source, /okBtn\.classList\.add\('wbs-modal-danger'\)/, '第二级必须换成红色危险按钮');
  assert.match(source, /armTimer = setTimeout\(function \(\) \{[\s\S]*?\}, 700\);/, '第二级按钮要有冷却，避免连点跳过');
  // 删除按钮的说明要写明会同步删除其他账号的副本。
  assert.match(inject, /id="wbs-sess-delete" title="删除选中（同步删除所有账号的同源副本）"/);
});
test('删除确认的每条文案都有英文翻译，两级提示都走 t()', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const table = inject.slice(inject.indexOf('var WBS_I18N_EN = {'), inject.indexOf('\n  };', inject.indexOf('var WBS_I18N_EN = {')));
  const keys = [
    '删除 {n} 个会话？',
    '将删除 {n} 个会话，涉及 {m} 个账号。',
    '包含所选会话及其所有已关联副本，删除无法撤销。',
    '再次确认永久删除',
    '删除后无法恢复。',
    '其它账号里的同源会话、消息文件和本地缓存会一起删除，之后的同步也不会重新生成。',
    '如果还要保留其中任一会话，请点取消。',
    '继续确认',
    '永久删除',
    '删除中…',
  ];
  for (const key of keys) {
    assert.ok(table.includes("'" + key + "'"), '缺少 i18n 文案: ' + key);
  }
  const modal = inject.match(/function openDeleteModal\(ids\) \{[\s\S]*?function selectedSessIds\(\)/)[0];
  // 两级提示的正文都要经过 t()，否则英文包（WorkDaddy AI / CodeDaddy）会退回中文。
  assert.match(modal, /tr\('将删除 ' \+ previewTotal \+ ' 个会话，涉及 ' \+ previewAccounts \+ ' 个账号。'\)/);
  assert.match(modal, /tr\('删除后无法恢复。'\)/);
  assert.match(modal, /tr\('其它账号里的同源会话、消息文件和本地缓存会一起删除，之后的同步也不会重新生成。'\)/);
  assert.match(modal, /tr\('如果还要保留其中任一会话，请点取消。'\)/);
});
// 静态断言抓不到作用域错误：openDeleteModal 曾误用 IDE 模式里的 t()，实际点击时
// 直接 ReferenceError，表现就是「点删除毫无反应」。这里把函数原样放进沙箱，用
// 假 DOM 驱动两次点击，确认两级提示、冷却、提交都真的跑得通。
test('删除弹窗在真实作用域里可以打开、进入第二级并提交', async () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const block = inject.slice(
    inject.indexOf('    function openDeleteModal(ids) {'),
    inject.indexOf('    function selectedSessIds() {')
  );
  assert.ok(block, 'openDeleteModal 实现必须可定位');
  // 会话面板作用域没有 t()，误用会点不动；toast 误写成 toastr 同样是运行时错误。
  assert.doesNotMatch(block, /(?<![A-Za-z0-9_$.])t\('/, '不能直接调用 t()');
  assert.doesNotMatch(block, /toastr\(/, 'toast 不能被误改名');
  assert.match(block, /function tr\(value\) \{ return wbsTranslateString\(value, WBS_LANGUAGE\); \}/);

  function fakeEl() {
    const classes = new Set();
    return {
      textContent: '', innerHTML: '', disabled: false, onclick: null,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      setAttribute() {}, removeAttribute() {}, focus() {},
    };
  }
  const els = { title: fakeEl(), body: fakeEl(), ok: fakeEl(), cancel: fakeEl() };
  const calls = [];
  const sandbox = {
    sessionsPane: {
      querySelector: (sel) => ({
        '#wbs-sess-modal-title': els.title,
        '#wbs-sess-modal-body': els.body,
        '#wbs-sess-modal-ok': els.ok,
        '#wbs-sess-modal-cancel': els.cancel,
      }[sel] || fakeEl()),
    },
    api: (apiPath, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ apiPath, body });
      return Promise.resolve(body.preview
        ? { total: 3, accounts: 2, cascaded: 2, previewToken: 'tok' }
        : { deleted: 3, cascaded: 2 });
    },
    toast: (message) => calls.push({ toast: message }),
    root: {},
    showSessModal: (show) => calls.push({ modal: show }),
    loadSessions: () => calls.push({ reload: true }),
    wbsTranslateString: (value) => value,
    WBS_LANGUAGE: 'zh',
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.openDeleteModal = openDeleteModal;', sandbox);

  sandbox.openDeleteModal(['sess-1']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(els.body.textContent, /涉及 2 个账号/, '第一级必须显示账号数');
  assert.equal(els.ok.textContent, '继续确认');
  assert.equal(els.ok.disabled, false);

  // 第一次点击只进入第二级，不能直接删除。
  els.ok.onclick();
  assert.equal(els.title.textContent, '再次确认永久删除');
  assert.match(els.body.innerHTML, /删除后无法恢复。/);
  assert.match(els.body.innerHTML, /其它账号里的同源会话、消息文件和本地缓存会一起删除/);
  assert.match(els.body.innerHTML, /请点取消/);
  assert.equal(els.ok.classList.contains('wbs-modal-danger'), true, '第二级必须是红色危险按钮');
  assert.equal(els.ok.disabled, true, '进入第二级后要先禁用，防连点');
  assert.equal(calls.filter((call) => call.apiPath === '/api/sessions/delete').length, 1, '第一级只做预览');

  // 冷却结束后才能真的删。
  await new Promise((resolve) => setTimeout(resolve, 760));
  assert.equal(els.ok.disabled, false);
  els.ok.textContent = '';
  els.ok.onclick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const deletes = calls.filter((call) => call.apiPath === '/api/sessions/delete' && !call.body.preview);
  assert.equal(deletes.length, 1, '第二次点击必须提交删除');
  assert.equal(deletes[0].body.previewToken, 'tok');
  assert.equal(calls.some((call) => /^已删除 3 个会话/.test(call.toast || '')), true, '成功后要有提示');
  assert.equal(calls.some((call) => call.modal === false), true, '成功后要关闭弹窗');
  assert.equal(calls.some((call) => call.reload), true, '成功后要刷新列表');
});
