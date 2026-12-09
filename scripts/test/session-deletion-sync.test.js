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

test('已登记过的删除不重复写盘，但仍会收掉残留的活副本', async () => {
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
  // 上一次级联在删文件阶段失败：uid-b 的活副本还在。
  let removed = false;
  sandbox.sqliteQuery = async (sql) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [{ id: 'sess-a', user_id: 'uid-a' }];
    return removed ? [] : [{ id: 'sess-b', user_id: 'uid-b' }];
  };
  sandbox.deleteSessionCopies = async (ids) => {
    sandbox.deletedIds.push(...ids);
    removed = true;
    return { deleted: ids.length, filesRemoved: 0, rulesRemoved: 0 };
  };
  sandbox.recordSessionDeletion = () => { throw new Error('已登记过，不应重复写盘'); };
  sandbox.clearAutoCopyDeletionExclusions = () => { throw new Error('不应解除'); };

  const result = await sandbox.reconcile();
  // 沙箱返回的是另一个 realm 的对象，逐字段断言即可。
  assert.deepEqual(sandbox.deletedIds, ['sess-b']);
  assert.equal(result.deleted, 1);
  assert.equal(result.cleared, 0);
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
  assert.match(source, /如果还要保留其中任一会话，请点「取消」。/);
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
    '如果还要保留其中任一会话，请点「取消」。',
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
  assert.match(modal, /tr\('如果还要保留其中任一会话，请点「取消」。'\)/);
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
  assert.match(els.body.innerHTML, /请点「取消」/);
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
