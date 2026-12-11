'use strict';

// 审查整改回归：把 daemon.js 里已经修过的几条「静默错误 / 静默放行」行为锁死，
// 防止后续重构退回旧写法。纯源码断言只锁具体表达式；能真正跑逻辑的都用 vm
// 把实现原样搬进沙箱执行，避免「关键词出现就通过」的假覆盖。
//
// 覆盖范围：
//   F1  恢复会话必须按真实影响行数报告，不能给前端「看起来成功」的回执；
//   F4  CodeDaddy 会话列表遇到单条坏 JSON 只能跳过，不能整表读不出来；
//   F8  官方删除核对按 (deleted_at, id) 游标分页取空，不能再被 LIMIT 截断；
//   F9  目标账号已判定删除时，排除判断优先于「还有候选副本」；
//   F20 会话归属歧义必须 409 + code，不能被 500 吞掉；
//   F16 切号后渲染进程账号复核失败要能被 /api/status 暴露；
//   S6  更新包下载必须逐跳校验重定向目标；
//   S12 安装前拿不到可信 SHA-256 必须拒绝安装；
//   F18 覆盖主库的每条路径都要失效只读连接缓存；
//   F14/F17 安装回执要按白名单清洗，到期分支先停定时器再返回。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
function readSource(...segments) {
  return fs.readFileSync(path.join(scriptsDir, ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}
const daemonSource = readSource('daemon.js');

function extract(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return source.slice(start, end);
}

// 用锚点定位调用点，再在邻近窗口里断言，避免「全文出现过一次就算接线」。
function windowAfter(anchor, size = 900) {
  const at = daemonSource.indexOf(anchor);
  assert.ok(at > 0, '找不到锚点: ' + anchor);
  return daemonSource.slice(at, at + size);
}

// 顶层函数的函数体：从起点截到第一处列首的 `}`，避免把后面的函数一起吞进来。
function functionBody(startMarker) {
  return extract(daemonSource, startMarker, '\n}\n');
}

// ── F1 恢复会话 ────────────────────────────────────────────────────────────
// 把 /api/sessions/restore 的处理器原样放进沙箱：只替换存储层与 lineage 撤销，
// 用真实的 UPDATE 影响行数驱动「成功 / 404 / 存储层不支持 changes」三条分支。
function restoreSandbox(options = {}) {
  const block = extract(
    daemonSource,
    "if (req.method === 'POST' && p === '/api/sessions/restore') {",
    '\n  // 真实鼠标点击'
  );
  const state = { queries: [], runs: [], responses: [], logs: [], cleared: [], released: [], order: [] };
  const sandbox = {
    DATA_DIR: 'restore-sandbox',
    rows: options.rows || [{ id: 'sess-a', user_id: 'uid-a' }],
    changes: options.changes,
    invalidUid: options.invalidUid || '',
    state,
    log: (line) => state.logs.push(line),
    json: (res, code, obj) => {
      // 沙箱是另一个 realm：先归一成普通对象，深比较才不会挂在原型上。
      state.responses.push({ code, obj: JSON.parse(JSON.stringify(obj)) });
      res.code = code;
      res.body = obj;
    },
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    // 用真实的批次校验：非法 id 仍应 400，和 daemon 走的同一条路径。
    normalizeSessionIdBatch: require('../session-db.js').normalizeSessionIdBatch,
    SESSION_SEARCH: { clearRemoved: () => {}, scheduleSession: () => {} },
    assertSessionAccountIdentity: (uid) => {
      if (sandbox.invalidUid && String(uid || '') === sandbox.invalidUid) {
        const error = new Error('无法可靠区分会话归属');
        error.code = 'WBS_AMBIGUOUS_SESSION_ACCOUNT';
        throw error;
      }
      return uid;
    },
    sqliteQuery: async (sql, params) => {
      state.queries.push({ sql, params: Array.from(params || []) });
      const wanted = new Set(Array.from(params || [], (value) => String(value)));
      return sandbox.rows.filter((row) => wanted.has(String(row.id)));
    },
    sqliteRun: async (sql, params) => {
      state.runs.push({ sql, params: Array.from(params || []) });
      state.order.push('update');
      // changes 缺省模拟「存储层不支持 changes」（CodeBuddy），null 之外都按真实影响行数。
      if (sandbox.changes === undefined) return undefined;
      return { changes: sandbox.changes };
    },
    clearAutoCopyDeletionExclusions: (dir, rows, opts) => {
      state.cleared.push({ dir, rows: Array.from(rows, (row) => ({ id: row.id, user_id: row.user_id })), opts: opts || {} });
      state.order.push('clear');
      return rows.length;
    },
    releaseSessionDeletionLineage: (dir, uid, id) => {
      state.released.push({ dir, uid, id });
      return { released: true, lineageId: 'lineage-' + String(id), members: [] };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    'this.handleRestore = function (req, res, p, readBody) {' + block + '\n};',
    sandbox
  );
  return sandbox;
}

async function runRestore(sandbox, body) {
  await sandbox.handleRestore({ method: 'POST' }, {}, '/api/sessions/restore', async () => body);
  return sandbox.state.responses[sandbox.state.responses.length - 1];
}

test('F1 恢复只在真的撤销删除态时算成功：仍用 changes 且仍在更新后解除排除', () => {
  const block = extract(
    daemonSource,
    "if (req.method === 'POST' && p === '/api/sessions/restore') {",
    '\n  // 真实鼠标点击'
  );
  assert.match(
    block,
    /"UPDATE sessions SET deleted_at = NULL, updated_at = \? WHERE deleted_at IS NOT NULL AND id IN \(" \+ sqlPlaceholders\(ids\)/,
    'UPDATE 必须带 deleted_at IS NOT NULL，避免把活着的会话算成恢复'
  );
  assert.match(
    block,
    /const changedRows = updateResult && updateResult\.changes != null \? Number\(updateResult\.changes\) : null;/,
    '必须读真实影响行数'
  );
  assert.match(
    block,
    /const restored = Number\.isFinite\(changedRows\) \? changedRows : before\.length;/,
    '不支持 changes 的存储层才退回 SELECT 命中行数'
  );
  assert.match(
    block,
    /if \(!restored\) \{\s*return json\(res, 404, \{ ok: false, error: '会话不存在或未处于删除状态' \}\);/,
    '命中 0 行必须 404，不能返回成功回执'
  );
  assert.match(
    block,
    /releaseSessionDeletionLineage\(DATA_DIR, row\.user_id, row\.id\)/,
    '恢复必须按 uid + id 撤销删除 lineage'
  );
  assert.match(
    block,
    /return json\(res, 200, \{ ok: true, restored, requested: ids\.length, releasedLineages \}\);/,
    '响应必须回传 releasedLineages'
  );
  const updateAt = block.indexOf('sqliteRun(');
  const clearAt = block.indexOf('clearAutoCopyDeletionExclusions(DATA_DIR, before, { lineageWide: true })');
  assert.ok(updateAt > 0 && clearAt > updateAt, '解除同步排除必须在 UPDATE 之后执行');
});

test('F1 执行级：changes=1 才解除排除并返回 lineage，changes=0 返回 404 且不写元数据', async () => {
  const ok = restoreSandbox({ changes: 1 });
  const success = await runRestore(ok, { ids: ['sess-a'] });
  assert.equal(success.code, 200);
  assert.equal(success.obj.restored, 1);
  assert.deepEqual(success.obj.releasedLineages, ['lineage-sess-a']);
  // UPDATE 先落库，再解除排除：顺序反了会让下一次同步把会话又删回去。
  assert.deepEqual(ok.state.order, ['update', 'clear']);
  assert.deepEqual(ok.state.released, [{ dir: 'restore-sandbox', uid: 'uid-a', id: 'sess-a' }]);
  assert.equal(ok.state.cleared.length, 1);
  assert.deepEqual(ok.state.cleared[0].rows, [{ id: 'sess-a', user_id: 'uid-a' }]);
  assert.equal(ok.state.cleared[0].opts.lineageWide, true);

  const none = restoreSandbox({ changes: 0 });
  const missing = await runRestore(none, { ids: ['sess-a'] });
  assert.equal(missing.code, 404);
  assert.equal(missing.obj.ok, false);
  assert.match(missing.obj.error, /会话不存在或未处于删除状态/);
  assert.deepEqual(none.state.cleared, [], '命中 0 行时不能解除任何排除');
  assert.deepEqual(none.state.released, [], '命中 0 行时不能撤销 lineage');

  // CodeBuddy 存储层不返回 changes：退回 SELECT 命中的删除态行数，仍算恢复成功。
  const fallback = restoreSandbox({ changes: undefined });
  const legacy = await runRestore(fallback, { ids: ['sess-a'] });
  assert.equal(legacy.code, 200);
  assert.equal(legacy.obj.restored, 1);
});

// ── F4 CodeDaddy 会话列表逐条容错 ──────────────────────────────────────────
function readItemsSandbox(items) {
  const block = extract(daemonSource, 'readItems: async () => {', '\n  writeChanges: async changes => {');
  const state = { registered: [], logs: [], items };
  const sandbox = {
    codeBuddyNative: { sessionItems: async () => state.items },
    codeBuddyFiles: {
      register: (record) => state.registered.push({
        id: record && record.id,
        user_id: record && record.user_id,
        cwd: record && record.cwd,
      }),
    },
    log: (line) => state.logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext('this.readItems = ({ ' + block + '\n}).readItems;', sandbox);
  return { sandbox, state };
}

test('F4 CodeDaddy 会话列表逐条 JSON.parse 保护，坏条目跳过而不是整表失败', () => {
  const block = extract(daemonSource, 'readItems: async () => {', '\n  writeChanges: async changes => {');
  assert.match(block, /const items=await codeBuddyNative\.sessionItems\(\);/);
  assert.match(block, /for\(const item of items\) \{/, '必须逐条处理，不能一把 JSON.parse 整段');
  assert.match(block, /const r=JSON\.parse\(item\.value\);/, 'parse 必须落在单条循环里');
  assert.match(block, /catch \(error\) \{\s*skipped\+\+;/, '坏条目必须计数而不是上抛');
  assert.match(block, /if \(skipped\) log\('\[codebuddy-sessions\] 本次读取共跳过 ' \+ skipped \+ ' 条坏记录'\);/);
  // 整体读取失败（原生服务掉线）仍要上抛：只有单条 item 的解析被兜住。
  assert.ok(
    block.indexOf('await codeBuddyNative.sessionItems()') < block.indexOf('for(const item of items)'),
    'sessionItems() 必须在 try/catch 之外，整体失败才能上抛'
  );
  assert.doesNotMatch(block, /catch[\s\S]{0,80}?return \[\]/, '整体读取失败不能退化成空列表');
});

test('F4 执行级：一条合法 + 一条坏 JSON，只有合法记录被登记，坏条目计入 skipped', async () => {
  const items = [
    { id: 'good', value: JSON.stringify({ conversationId: 'c-1', userId: 'uid-a', cwd: '/workspace/a' }) },
    { id: 'broken', value: '{"conversationId":"c-2","userId":' },
  ];
  const { sandbox, state } = readItemsSandbox(items);
  const returned = await sandbox.readItems();
  assert.equal(returned, items, 'readItems 必须把原始 items 原样交给上层写库');
  assert.deepEqual(state.registered, [{ id: 'c-1', user_id: 'uid-a', cwd: '/workspace/a' }]);
  assert.equal(
    state.logs.some((line) => /跳过无法解析的会话记录: broken/.test(line)),
    true,
    '必须点名坏条目的 id 便于排查'
  );
  assert.equal(state.logs.some((line) => /共跳过 1 条坏记录/.test(line)), true);

  // 原生服务整体失败（返回 Promise.reject）必须冒泡，不能被逐条 catch 吞掉。
  state.items = null;
  const broken = readItemsSandbox(items);
  broken.sandbox.codeBuddyNative.sessionItems = async () => { throw new Error('native service down'); };
  await assert.rejects(() => broken.sandbox.readItems(), /native service down/);
  assert.deepEqual(broken.state.registered, [], '整体失败时不能登记任何记录');
});

// ── F8 官方删除核对 ────────────────────────────────────────────────────────
function reconcileSandbox(options) {
  const block = extract(
    daemonSource,
    'async function reconcileOfficialSessionDeletions() {',
    '\n// Thin wrapper'
  );
  const state = {
    queries: [], runs: [], pages: 0, deleted: [], recorded: [], cleared: [],
    liveCopies: options.liveCopies || [],
    restoreCandidates: options.restoreCandidates || [],
  };
  const sandbox = {
    DATA_DIR: 'reconcile-sandbox',
    config: options.config,
    state,
    log: () => {},
    sharedSessionPoolEnabled: () => false,
    readAutoCopyConfig: () => sandbox.config,
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    sqliteQuery: async (sql, params) => {
      state.queries.push({ sql, params: Array.from(params || []) });
      if (sql.includes('deleted_at IS NOT NULL')) {
        state.pages += 1;
        if (state.pages === 1) return options.firstPage;
        if (state.pages === 2) return options.nextPage || [];
        return [];
      }
      if (sql.includes('deleted_at IS NULL') && sql.includes('id IN (')) {
        // 残留活副本查询带 is_background_automation 过滤，恢复分支的查询没有。
        return sql.includes('COALESCE') ? state.liveCopies : state.restoreCandidates;
      }
      return [];
    },
    sqliteRun: async (sql, params) => {
      state.runs.push({ sql, params: Array.from(params || []) });
    },
    deleteSessionCopies: async (ids, rows, copiedOptions) => {
      state.deleted.push({
        ids: Array.from(ids || []),
        rows: Array.from(rows || [], (row) => ({ id: row.id, user_id: row.user_id })),
        options: JSON.parse(JSON.stringify(copiedOptions || {})),
      });
      return { deleted: Array.from(ids || []).length, filesRemoved: 0, rulesRemoved: 0 };
    },
    recordSessionDeletion: (dir, rows, copiedOptions) => {
      state.recorded.push({
        rows: Array.from(rows || [], (row) => ({ id: row.id, user_id: row.user_id })),
        options: JSON.parse(JSON.stringify(copiedOptions || {})),
      });
      return Array.from(rows || []).length;
    },
    clearAutoCopyDeletionExclusions: (dir, rows, copiedOptions) => {
      state.cleared.push({
        rows: Array.from(rows || [], (row) => ({ id: row.id, user_id: row.user_id })),
        options: JSON.parse(JSON.stringify(copiedOptions || {})),
      });
      return Array.from(rows || []).length;
    },
    invalidateSessionSize: () => {},
    SESSION_SEARCH: { removeSession: () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.reconcile = reconcileOfficialSessionDeletions;', sandbox);
  return { sandbox, state };
}

const DELETION_PAGE_SIZE = Number(
  (/const DELETION_PAGE_SIZE = (\d+);/.exec(daemonSource) || [])[1]
);

test('F8 官方删除核对按 (deleted_at, id) 游标分页取空，不再有 LIMIT 5000 的单次截断', () => {
  const block = extract(
    daemonSource,
    'async function reconcileOfficialSessionDeletions() {',
    '\n// Thin wrapper'
  );
  assert.ok(DELETION_PAGE_SIZE > 0, '必须能读到 DELETION_PAGE_SIZE');
  assert.match(block, /ORDER BY deleted_at DESC, id DESC/, '分页必须按 (deleted_at, id) 稳定排序');
  assert.match(
    block,
    /const pageRows = deletionCursor[\s\S]{0,400}?\(deleted_at < \? OR \(deleted_at = \? AND id < \?\)\)/,
    '后续页必须带 (deleted_at, id) 游标条件'
  );
  assert.match(block, /if \(!pageRows\.length\) break;/, '取空即退出，不能靠固定次数猜');
  assert.match(
    block,
    /const nextCursor = \{ deletedAt: lastRow\.deleted_at, id: String\(lastRow\.id \|\| ''\) \};/,
    '游标必须由本页最后一行推进'
  );
  assert.match(block, /if \(!nextCursor\.deletedAt \|\| !nextCursor\.id\) break;/, '游标推进不了必须停，避免死循环');
  assert.match(
    block,
    /if \(deletionCursor && nextCursor\.deletedAt === deletionCursor\.deletedAt && nextCursor\.id === deletionCursor\.id\) break;/,
    '同一行重复返回必须停'
  );
  // 注释里会写「不再固定 LIMIT 5000」，只看真实代码行，别被注释蒙混。
  const codeOnly = block.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.doesNotMatch(codeOnly, /LIMIT\s+5000/, '不能再退回固定 5000 条的单次截断');
  assert.equal(
    (codeOnly.match(/LIMIT ' \+ DELETION_PAGE_SIZE/g) || []).length,
    2,
    '首页与后续页都必须按 DELETION_PAGE_SIZE 分页'
  );
  // 恢复判定必须用 uid + id 复合键：只按物理 id 会把另一账号仍被跳过的副本算成已恢复。
  assert.match(
    block,
    /const copyKey = \(uid, id\) => String\(uid \|\| ''\)\.trim\(\) \+ '\\0' \+ String\(id \|\| ''\)\.trim\(\);/,
    '复合键必须是 uid + \0 + id'
  );
  assert.match(block, /\.map\(\(row\) => copyKey\(row\.user_id, row\.id\)\)\);/, 'restoredIds 必须用复合键');
  assert.match(
    block,
    /const deletable = live\.filter\(\(row\) => !restoredIds\.has\(copyKey\(row\.user_id, row\.id\)\)\);/,
    'deletable 必须用同一套复合键比对'
  );
});

test('F8 执行级：超过一页的软删记录会被继续翻页处理，不丢后续删除', async () => {
  const filler = Array.from({ length: DELETION_PAGE_SIZE }, (_, index) => ({
    id: 'sess-filler-' + index,
    user_id: 'uid-filler',
    deleted_at: 900000 - index,
  }));
  const lastFiller = filler[filler.length - 1];
  const config = {
    allSessions: true,
    sessions: {
      'lineage-shared': {
        enabled: true,
        members: [{ uid: 'uid-a', id: 'sess-del' }, { uid: 'uid-b', id: 'sess-live' }],
        excludedUids: [],
      },
    },
    sessionIndex: { 'uid-a': { 'sess-del': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  const { sandbox, state } = reconcileSandbox({
    config,
    firstPage: filler,
    nextPage: [{ id: 'sess-del', user_id: 'uid-a', deleted_at: 100 }],
    liveCopies: [{ id: 'sess-live', user_id: 'uid-b' }],
  });
  const result = await sandbox.reconcile();
  assert.equal(state.pages, 2, '第一页满页时必须再翻一页');
  assert.deepEqual(state.queries[0].params, [], '首页不该带游标参数');
  assert.match(state.queries[1].sql, /\(deleted_at < \? OR \(deleted_at = \? AND id < \?\)\)/);
  assert.deepEqual(
    state.queries[1].params,
    [lastFiller.deleted_at, lastFiller.deleted_at, lastFiller.id],
    '游标必须来自上一页最后一行'
  );
  // 第二页里的官方删除必须被真的级联掉，证明没有被第一页截断。
  assert.equal(result.deleted, 1);
  assert.deepEqual(state.deleted, [{
    ids: ['sess-live'],
    rows: [{ id: 'sess-live', user_id: 'uid-b' }],
    options: { recordDeletion: false },
  }]);
  assert.deepEqual(state.recorded, [{
    rows: [{ id: 'sess-del', user_id: 'uid-a' }, { id: 'sess-live', user_id: 'uid-b' }],
    options: { preserveMembers: true },
  }]);
});

test('F8 执行级：同一物理 id 在 A 账号已恢复时，B 账号的活副本仍必须被删掉', async () => {
  const config = {
    allSessions: true,
    sessions: {
      'lineage-shared': {
        enabled: true,
        members: [{ uid: 'uid-a', id: 'sess-x' }, { uid: 'uid-b', id: 'sess-x' }],
        excludedUids: ['uid-a'],
      },
    },
    sessionIndex: { 'uid-a': { 'sess-x': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  const { sandbox, state } = reconcileSandbox({
    config,
    firstPage: [{ id: 'sess-x', user_id: 'uid-a', deleted_at: 100 }],
    liveCopies: [{ id: 'sess-x', user_id: 'uid-a' }, { id: 'sess-x', user_id: 'uid-b' }],
    restoreCandidates: [{ id: 'sess-x', user_id: 'uid-a' }, { id: 'sess-x', user_id: 'uid-b' }],
  });
  const result = await sandbox.reconcile();
  assert.equal(result.deleted, 1);
  assert.deepEqual(
    state.deleted[0].rows,
    [{ id: 'sess-x', user_id: 'uid-b' }],
    '只用 id 做键会把 B 账号仍被跳过的副本当成已恢复而漏删'
  );
  assert.equal(state.deleted[0].options.recordDeletion, false, '级联清理不能重复登记排除');
  // 恢复分支只解除真正恢复的那个账号。
  assert.equal(result.cleared, 1);
  assert.deepEqual(state.cleared[0].rows, [{ id: 'sess-x', user_id: 'uid-a' }]);
  assert.equal(state.cleared[0].options.lineageWide, true);
  assert.equal(state.runs.length, 1);
  assert.match(state.runs[0].sql, /UPDATE sessions SET deleted_at = NULL, updated_at = \? WHERE id IN \(/);
});

// ── F9 排除优先级 ──────────────────────────────────────────────────────────
test('F9 copySessionRecord：目标账号已排除时先转清理，不再走候选副本的复制/更新', () => {
  const body = functionBody('async function copySessionRecord(src, targetUid, options = {}) {');
  const excludeAt = body.indexOf('const targetExcluded = options.auto && isAutoCopyTargetExcluded(DATA_DIR, lineageId, targetUid);');
  assert.ok(excludeAt > 0, '必须显式计算 targetExcluded');
  const guard = body.slice(excludeAt, excludeAt + 1200);
  assert.match(guard, /if \(targetExcluded\) \{/, '排除判断不能被「有候选副本」短路');
  assert.match(
    guard,
    /await deleteSessionCopies\(\s*candidates\.map\(\(row\) => String\(row\.id \|\| ''\)\),\s*candidates\.map\(\(row\) => \(\{ id: String\(row\.id \|\| ''\), user_id: targetUid \}\)\),\s*\{ recordDeletion: false \}/,
    '残留副本必须转清理，且不重复登记排除'
  );
  assert.match(guard, /return \{ status: 'skipped', reason: 'target-excluded'/, '排除必须直接跳过并说明原因');
  // 排除判断必须早于恢复探测（同名同工作区找旧行）与快照复制路径。
  const fallbackAt = body.indexOf('if (!candidates.length && (!mapping || !mapping.targetId) && sourceRow.cwd)');
  const snapshotAt = body.indexOf('const readAndRepairSnapshot');
  assert.ok(fallbackAt > excludeAt, '排除判断必须早于「恢复旧目标行」探测');
  assert.ok(snapshotAt > excludeAt, '排除判断必须早于快照复制');
  assert.doesNotMatch(body, /targetExcluded\s*&&\s*candidates\.length/, '排除判定不能依赖候选副本数量');
});

test('F9 计划阶段的 requested 分支同样先判 targetExcludedLineages', () => {
  const requestedBranch = extract(
    daemonSource,
    'const requestedRow = requested.has(String(row.id || \'\'));',
    'const lineageId = rules.allLineages && rules.allLineages[String(row.id)];'
  );
  const excludeAt = requestedBranch.indexOf('if (lineageId && targetExcludedLineages.has(String(lineageId))) continue;');
  assert.ok(excludeAt > 0, 'requested 分支必须判排除');
  const pushAt = requestedBranch.indexOf('dirtyRows.push(row)');
  assert.ok(pushAt > excludeAt, '排除判断必须早于把会话塞进复制队列');
  assert.ok(
    excludeAt < requestedBranch.indexOf('if (mapping && targetDeletedIds && targetDeletedIds.has(String(mapping.targetId))) continue;'),
    '排除优先于「目标已软删」判断，避免映射丢失时漏判'
  );
  // 非 requested 的常规分支同样保留排除判断。
  assert.match(
    daemonSource,
    /const lineageId = rules\.allLineages && rules\.allLineages\[String\(row\.id\)\];\s*const mapping = lineageId \? mappings\.get\(String\(lineageId\)\) : null;\s*\/\/[^\n]*\n\s*if \(lineageId && targetExcludedLineages\.has\(String\(lineageId\)\)\) continue;/
  );
});

// ── F20 归属歧义 409 ───────────────────────────────────────────────────────
test('F20 会话归属歧义返回 409 + code，其它错误转发 error.code', () => {
  // 错误码与文案必须与 account-identity.js 的现值一致：这里直接跑它的解析器取值，
  // 不硬编码字符串，避免两边各写一份而悄悄漂移。
  const { createSessionAccountResolver } = require('../account-identity.js');
  const resolver = createSessionAccountResolver([
    { uid: 'wdent-a', rawUid: 'raw-shared' },
    { uid: 'wdent-b', rawUid: 'raw-shared' },
  ]);
  let ambiguity = null;
  try { resolver.assertUnambiguous('raw-shared'); } catch (error) { ambiguity = error; }
  assert.ok(ambiguity, '个人版/企业版共用官方 UID 必须被判为归属歧义');
  const code = ambiguity.code;
  const message = ambiguity.message;

  const failureBlock = extract(
    daemonSource,
    "if (e && e.code === '" + code + "') {",
    'return json(res, unavailable ? 503 : 500, failure);'
  );
  assert.match(failureBlock, /return json\(res, 409, \{/, '归属歧义必须是 409，不能被 500 吞掉');
  assert.match(failureBlock, /code: e\.code,/, '响应必须带 code，前端才能区分原因');
  assert.ok(
    failureBlock.includes("error: '" + message + "'"),
    '409 的说明文案必须与 account-identity.js 一致：' + message
  );
  assert.match(
    failureBlock,
    /if \(e && e\.code\) failure\.code = e\.code;/,
    '其它已知错误码也要转发，否则前端只能看到不可重试的 500'
  );
});

// ── F16 切号复核 ──────────────────────────────────────────────────────────
function verifySwitchSandbox() {
  const delaysLine = (daemonSource.match(/const SWITCH_ACCOUNT_RECHECK_DELAYS_MS = \[[^\]]*\];/) || [])[0];
  assert.ok(delaysLine, '必须声明 SWITCH_ACCOUNT_RECHECK_DELAYS_MS');
  const block = extract(
    daemonSource,
    'async function verifySwitchAccountInRenderer(acct) {',
    '\n// 切号后的共享池归属迁移'
  );
  const state = { rendererUid: '', reloads: 0, logs: [] };
  const sandbox = {
    switchUnverified: null,
    state,
    // 复核函数按产品分支：WorkBuddy 走渲染进程 SDK，CodeDaddy 回读原生登录文件。
    PROFILE: { kind: 'workbuddy' },
    invalidateCurrentAccountCache: () => { state.cacheCleared = true; },
    currentAccount: () => state.currentAccount || null,
    accountIdentity: (value) => String((value && value.uid) || ''),
    log: (line) => state.logs.push(line),
    // 真实等待 5/15/30/60 秒毫无意义：用 setImmediate 保留轮次语义。
    setTimeout: (fn) => setImmediate(fn),
    readRendererAccountUid: async () => state.rendererUid,
    reloadWorkBuddyPage: async () => { state.reloads += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    delaysLine + '\n' + block + '\nthis.verifySwitchAccountInRenderer = verifySwitchAccountInRenderer;',
    sandbox
  );
  return { sandbox, state };
}

test('F16 切号复核：多轮轮询仍不匹配就置 switchUnverified，由 /api/status 暴露', async () => {
  assert.match(
    daemonSource,
    /const SWITCH_ACCOUNT_RECHECK_DELAYS_MS = \[5000, 15000, 30000, 60000\];/,
    '复核必须按 5/15/30/60 秒多轮轮询'
  );
  const verifyBlock = extract(
    daemonSource,
    'async function verifySwitchAccountInRenderer(acct) {',
    '\n// 切号后的共享池归属迁移'
  );
  assert.match(verifyBlock, /for \(const delay of SWITCH_ACCOUNT_RECHECK_DELAYS_MS\) \{/, '必须逐轮复核');
  assert.match(verifyBlock, /switchUnverified = \{ uid: expectedUid, at: Date\.now\(\) \};/, '全部轮次失败必须置位');
  assert.match(
    verifyBlock,
    /if \(switchUnverified && switchUnverified\.uid === expectedUid\) switchUnverified = null;/,
    '复核通过必须清掉旧的未核实状态'
  );
  // /api/status 只在鉴权分支输出，公开分支不能泄露账号级诊断。
  const statusBlock = extract(daemonSource, "if (req.method === 'GET' && p === '/api/status') {", 'return json(res, 200, status);');
  const authAt = statusBlock.indexOf('if (authenticated) {');
  const flagAt = statusBlock.indexOf('if (switchUnverified) status.switchUnverified = true;');
  assert.ok(authAt > 0 && flagAt > authAt, 'switchUnverified 必须在 /api/status 的鉴权分支里输出');
  // 新的切号请求必须清空上一次的结论，否则面板会一直挂着旧的红点。
  assert.match(
    daemonSource,
    /const acct = await switchAccountForProfile\(uid\);\s*\/\/ 新的切号请求取代上一次的复核结论：未核实状态在本次复核完成后再置位。\s*switchUnverified = null;/,
    '切号开始必须先清空旧结论'
  );
});

test('F16 执行级：复核不匹配时补刷一次并置位，匹配时清空旧结论', async () => {
  const mismatch = verifySwitchSandbox();
  mismatch.state.rendererUid = 'uid-old';
  await mismatch.sandbox.verifySwitchAccountInRenderer({ uid: 'uid-new' });
  assert.equal(mismatch.state.reloads, 1, '刷新后仍是旧账号要补刷一次（且只补一次）');
  assert.ok(mismatch.sandbox.switchUnverified, '轮询结束仍不匹配必须置位');
  assert.equal(mismatch.sandbox.switchUnverified.uid, 'uid-new');
  assert.equal(
    mismatch.state.logs.some((line) => /渲染进程账号复核未通过/.test(line)),
    true,
    '失败必须留下可诊断日志'
  );

  const matched = verifySwitchSandbox();
  matched.state.rendererUid = 'uid-new';
  matched.sandbox.switchUnverified = { uid: 'uid-new', at: 1 };
  await matched.sandbox.verifySwitchAccountInRenderer({ uid: 'uid-new' });
  assert.equal(matched.sandbox.switchUnverified, null, '复核通过后旧结论必须清空');
  assert.equal(matched.state.reloads, 0, '账号一致时不该补刷');

  // 没有目标 uid（未登录）时什么都不做，不能凭空置位。
  const skipped = verifySwitchSandbox();
  await skipped.sandbox.verifySwitchAccountInRenderer({ uid: '' });
  assert.equal(skipped.sandbox.switchUnverified, null);

  // CodeDaddy 没有 wb.account SDK：登录文件确认目标账号即通过，不能再置位。
  const codebuddy = verifySwitchSandbox();
  codebuddy.sandbox.PROFILE = { kind: 'codebuddy' };
  codebuddy.state.currentAccount = { uid: 'uid-new' };
  codebuddy.sandbox.switchUnverified = { uid: 'uid-new', at: 1 };
  await codebuddy.sandbox.verifySwitchAccountInRenderer({ uid: 'uid-new' });
  assert.equal(codebuddy.sandbox.switchUnverified, null, '登录文件确认后必须清空未核实状态');
  assert.equal(codebuddy.state.reloads, 0, '登录文件已确认时不再补刷页面');
});

// ── S6 回退下载逐跳校验 ────────────────────────────────────────────────────
test('S6 回退下载：禁自动重定向、逐跳解析 Location、主机白名单与末跳复核', () => {
  // 只截下载函数本身：别的 PowerShell 脚本（探测、校验和）里也有 ErrorActionPreference。
  const ps = extract(daemonSource, 'function downloadUrlToFilePowerShell(url, dest, options)', '\nasync function downloadAssetWithFallback');
  assert.match(ps, /'\s*\$req\.AllowAutoRedirect = \$false;',/, '.NET 自动重定向会跟到任意主机，必须关掉');
  assert.match(ps, /'\s*\$redirect = \[string\]\$r\.Headers\["Location"\];'/, '3xx 必须自己解析 Location');
  assert.match(
    ps,
    /'\s*if \(\[Uri\]::IsWellFormedUriString\(\$redirect, \[UriKind\]::Absolute\)\) \{ \$next = \[Uri\]\$redirect \} else \{ \$next = \[Uri\]::new\(\[Uri\]\$url, \$redirect\) \}'/,
    '相对 Location 必须按当前 URL 解析成绝对地址'
  );
  assert.match(ps, /'\s*if \(\$next\.Scheme -ne "https"\)/, '每一跳都必须是 https');
  assert.match(ps, /'\s*if \(\$next\.Port -ne 443\)/, '每一跳都必须走 443');
  const hostWhitelist = "($nextHost -eq \"github.com\" -or $nextHost -eq \"api.github.com\" -or $nextHost -eq \"gitee.com\" -or $nextHost.EndsWith(\".githubusercontent.com\") -or $nextHost.EndsWith(\".gitee.com\"))";
  assert.ok(ps.includes(hostWhitelist), '每一跳的主机白名单必须覆盖 github.com/api.github.com/gitee.com 及其 CDN 子域');
  for (const host of ['github.com', 'api.github.com', 'gitee.com', 'githubusercontent.com']) {
    assert.ok(ps.includes(host), '白名单缺少 ' + host);
  }
  assert.match(ps, /'\s*if \(-not \$hostAllowed\) \{ \[Console\]::Error\.WriteLine\("重定向目标不在白名单: " \+ \$nextHost\); exit 5 \}'/);
  assert.match(ps, /'\s*\[Console\]::Out\.WriteLine\("__FINALURL__" \+ \$url\);'/, '末跳地址必须回传给 JS');

  // JS 侧再复核一次：脚本规则被绕过或脚本被替换时仍不能把非白名单内容当更新包。
  const js = windowAfter('const finalUrl = (/__FINALURL__', 600);
  assert.match(js, /if \(finalUrl && !validateAssetUrl\(finalUrl\)\) \{/);
  assert.match(js, /return fail\(new Error\('下载重定向的最终地址不在允许的白名单: ' \+ finalUrl\)\);/);

  // 与 JS 的 validateAssetUrl 保持同一套主机规则。
  const { validateAssetUrl } = require('../update-service.js');
  assert.equal(validateAssetUrl('https://api.github.com/repos/a/b'), true);
  assert.equal(validateAssetUrl('https://objects.githubusercontent.com/x.zip'), true);
  assert.equal(validateAssetUrl('https://gitee.com/a/b.zip'), true);
  assert.equal(validateAssetUrl('https://evil.example.com/payload.zip'), false);
});

// ── S12 更新哈希拒绝 ──────────────────────────────────────────────────────
test('S12 安装前缺少可信 SHA-256 必须拒绝，不再有「只校验非空」的放行分支', () => {
  const block = extract(
    daemonSource,
    '// 安装前复核哈希：拿不到可信摘要就不安装。',
    '// 复用安装目录内已有的 apply-update.ps1'
  );
  assert.match(
    block,
    /const expectedSha = \/\\b\[a-f0-9\]\{64\}\\b\/i\.test\(String\(updateState\.assetSha256 \|\| ''\)\)/,
    '必须按 64 位十六进制判定「可信摘要」'
  );
  assert.match(block, /if \(!expectedSha\) \{\s*updateState\.status = 'error';/, '缺哈希必须直接进错误态');
  assert.match(block, /'安装包缺少可信的 SHA-256 校验值，已停止安装'/, '拒绝安装的文案必须可诊断');
  assert.match(block, /if \(!verifySha256\(packagePath, expectedSha\)\) \{/, '有摘要还必须真的比对包');
  // 旧漏洞形态：没有摘要时只看文件非空/大小就放行。
  assert.doesNotMatch(block, /if \(!expectedSha\) return;/, '缺哈希不能静默放行');
  assert.doesNotMatch(block, /expectedSha \|\|/, '不能拿别的值兜底成 expectedSha');
  assert.doesNotMatch(block, /if \(!expectedSha\) \{[\s\S]{0,200}?updateState\.verified = true/, '缺哈希不能把包标记为已校验');
  assert.doesNotMatch(block, /statSync\(packagePath\)[\s\S]{0,80}?updateState\.verified = true/, '不能只凭文件存在就标记已校验');
});

// ── F18 读缓存失效接线 ────────────────────────────────────────────────────
test('F18 invalidateReadCache 已导入，且覆盖主库的每条路径都调用', () => {
  assert.match(
    daemonSource,
    /const \{ invalidateReadCache \} = require\('\.\/session-db\.js'\);/,
    '必须从 session-db 导入 invalidateReadCache'
  );
  const { invalidateReadCache } = require('../session-db.js');
  assert.equal(typeof invalidateReadCache, 'function');

  // 恢复成功：主库被整体覆盖后必须失效只读连接。
  assert.match(
    windowAfter("log(`[shared-pool] 已恢复备份 ${path.basename(result.dir)}，共享池已自动关闭`);", 700),
    /try \{ invalidateReadCache\(\); \} catch \(error\) \{ log\('\[shared-pool\] 恢复后失效会话读取缓存失败: '/,
    '恢复成功后必须失效读缓存'
  );
  // 恢复失败 catch：可能已被写了一半，同样不可信。
  assert.match(
    windowAfter('// 覆盖失败/回滚/ERESTOREINCOMPLETE', 500),
    /try \{ invalidateReadCache\(\); \} catch \(_\) \{\}/,
    '恢复失败的分支也要失效读缓存'
  );
  // 启动时回滚上次中断的恢复。
  assert.match(
    windowAfter("log('[shared-pool] 已回滚上次中断的恢复: ' + restoreRecovery.undoDir);", 700),
    /try \{ invalidateReadCache\(\); \} catch \(cacheError\) \{/,
    '启动中断恢复回滚后必须失效读缓存'
  );
  // 恢复接口的后台任务 catch。
  const background = windowAfter("log('[shared-pool] 恢复备份失败: ' + message);", 1400);
  assert.match(background, /try \{ invalidateReadCache\(\); \} catch \(_\) \{\}/, '恢复接口后台任务失败必须失效读缓存');
  assert.ok(
    background.indexOf('recordSharedPoolRestoreBlocked') < background.indexOf('invalidateReadCache'),
    '先记阻断原因，再失效缓存'
  );
  // 会话库路径切换（嵌套位置）。
  const pathSwitch = windowAfter("log('[sessions] 会话库位于数据目录的嵌套位置，已切换: ' + PROFILE.sessionDb);", 500);
  assert.match(pathSwitch, /invalidateReadCache\(previousDbPath\);/, '旧路径的只读连接必须关掉');
  assert.match(pathSwitch, /invalidateReadCache\(PROFILE\.sessionDb\);/, '新路径的只读连接也必须重置');
});

// ── F14 / F17 安装回执 ─────────────────────────────────────────────────────
function watchSandbox(updateState, expired) {
  const block = extract(daemonSource, 'function watchApplyOutcome(attemptId, applyLogPath) {', '\n// 安装脚本越过统一截止时间');
  const timers = [];
  const cleared = [];
  const sandbox = {
    updateState,
    getUpdateAttemptTiming: () => ({ expired }),
    sanitizeUpdateReceipt: () => { throw new Error('到期分支不应解析回执'); },
    parseUpdateAttemptReceipts: () => { throw new Error('到期分支不应解析回执'); },
    updateDebug: () => {},
    log: () => {},
    fs: { readFileSync: () => { throw new Error('到期分支不应读取安装日志'); } },
    setInterval: (fn) => {
      const timer = { unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.push({ fn, timer });
      return timer;
    },
    clearInterval: (timer) => cleared.push(timer),
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.watchApplyOutcome = watchApplyOutcome;', sandbox);
  return { sandbox, timers, cleared };
}

test('F14 到期分支先 clearInterval 再 return，不读日志也不改状态', () => {
  const block = extract(daemonSource, 'function watchApplyOutcome(attemptId, applyLogPath) {', '\n// 安装脚本越过统一截止时间');
  assert.match(
    block,
    /if \(updateState\.attempt && getUpdateAttemptTiming\(updateState\.attempt\)\.expired\) \{\s*clearInterval\(timer\);\s*return;\s*\}/,
    '到期分支必须先停掉本定时器再返回，否则两个定时器同时写面板状态'
  );

  const attempt = { id: 'att-1' };
  const updateState = { status: 'installing', attemptId: 'att-1', attempt };
  const { sandbox, timers, cleared } = watchSandbox(updateState, true);
  sandbox.watchApplyOutcome('att-1', 'C:/tmp/apply.log');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].timer.unrefCalled, true, '定时器必须 unref，不能阻止进程退出');
  timers[0].fn();
  assert.equal(cleared.length, 1, '到期必须停掉轮询');
  assert.equal(cleared[0], timers[0].timer);
  assert.equal(updateState.status, 'installing', '到期由 watchdog 收尾，本定时器不能改状态');
  assert.deepEqual(updateState.attempt, attempt, '到期分支不能合并任何回执');
});

function receiptSandbox() {
  const block = extract(daemonSource, 'const UPDATE_RECEIPT_FIELD_TYPES = {', '\nfunction watchApplyOutcome(');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.sanitizeUpdateReceipt = sanitizeUpdateReceipt;', sandbox);
  return sandbox;
}

test('F17 回执合并走白名单函数，progress 与 status/stage/errorCode 都有类型规则', () => {
  const block = extract(daemonSource, 'const UPDATE_RECEIPT_FIELD_TYPES = {', '\nfunction watchApplyOutcome(');
  assert.match(block, /progress: 'number',/, 'progress 必须登记为 number');
  assert.match(block, /if \(key === 'progress' && \(value < 0 \|\| value > 100\)\) continue;/, 'progress 必须限制 0-100');
  assert.match(block, /if \(key === 'pid' && \(!Number\.isInteger\(value\) \|\| value <= 0\)\) continue;/);
  assert.match(
    block,
    /if \(\s*\(key === 'status' \|\| key === 'stage' \|\| key === 'errorCode'\) && !UPDATE_RECEIPT_ENUM_RE\.test\(value\)\) continue;/,
    'status/stage/errorCode 必须走枚举正则'
  );
  assert.match(block, /const UPDATE_RECEIPT_ENUM_RE = \/\^\[a-z\]\[a-z0-9-\]\{0,47\}\$\//);
  assert.match(block, /return accepted \? clean : null;/, '全是坏字段时返回 null，调用方据此忽略整条回执');

  const caller = windowAfter('const receipt = sanitizeUpdateReceipt(parseUpdateAttemptReceipts(tail, attemptId));', 400);
  assert.match(caller, /updateState\.attempt = Object\.assign\(\{\}, updateState\.attempt, receipt\);/, '回执只能经白名单合并');
  assert.doesNotMatch(
    daemonSource,
    /updateState\.attempt = parseUpdateAttemptReceipts\(/,
    '不能把未经清洗的回执直接写进状态'
  );

  const sandbox = receiptSandbox();
  const sanitize = sandbox.sanitizeUpdateReceipt;
  assert.deepEqual(
    Object.assign({}, sanitize({ attemptId: 'att-1', status: 'done', stage: 'replace', progress: 100, error: 'boom', pid: 42, retryable: true })),
    { attemptId: 'att-1', status: 'done', stage: 'replace', progress: 100, error: 'boom', pid: 42, retryable: true }
  );
  assert.equal(sanitize({ progress: 101, status: 'done' }).progress, undefined, 'progress>100 必须丢弃');
  assert.equal(sanitize({ progress: -1, status: 'done' }).progress, undefined, 'progress<0 必须丢弃');
  assert.equal((sanitize({ status: 'DONE' }) || {}).status, undefined, '大写状态不在枚举内');
  assert.equal((sanitize({ stage: 'replace files' }) || {}).stage, undefined, '带空格阶段名不可信');
  assert.equal((sanitize({ errorCode: 'EACCES' }) || {}).errorCode, undefined, '错误码必须是枚举格式');
  assert.equal((sanitize({ errorCode: 'e-accès' }) || {}).errorCode, undefined, '非 ASCII 错误码');
  assert.equal((sanitize({ pid: 0 }) || {}).pid, undefined, 'pid 必须是正整数');
  assert.equal((sanitize({ pid: 1.5 }) || {}).pid, undefined);
  assert.equal((sanitize({ retryable: 'yes' }) || {}).retryable, undefined, '布尔字段必须是真布尔');
  assert.equal(sanitize({ error: 'x'.repeat(3000) }).error.length, 2000, '字符串必须截断到上限');
  assert.equal(sanitize({ evil: 'payload' }), null, '未知字段不能灌进 attempt');
  assert.equal(sanitize(['done']), null, '数组不是回执');
  assert.equal(sanitize('done'), null, '字符串不是回执');
  assert.equal(sanitize(null), null);
});
