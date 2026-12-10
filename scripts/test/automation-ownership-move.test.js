'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { readAutomations, writeAutomations, validateTask } = require('../automation.js');
const {
  ACCOUNT_SCOPE_KEY,
  moveAutomationsToAccount,
  syncAutomationsToAccount,
  taskVisibleToAccount,
  selectScheduledTaskAccount,
} = require('../automation-account-sync.js');

// 共享会话池里任务只有一份：切号应该转移归属，而不是给新账号再复制一份。

function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-automation-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function seed(dataDir) {
  const tasks = [
    validateTask({
      id: 'task_old', name: '旧账号任务', enabled: false,
      trigger: { type: 'pageReady' }, schedule: { type: 'daily', time: '09:00' }, steps: [],
      lastRunAt: 1700000000123, history: [{ at: 1, ok: true }],
      [ACCOUNT_SCOPE_KEY]: ['uid-old'],
    }),
    validateTask({
      id: 'task_shared', name: '双账号任务', enabled: true,
      trigger: { type: 'pageLoaded' }, schedule: { type: 'daily', time: '08:00' }, steps: [],
      [ACCOUNT_SCOPE_KEY]: ['uid-old', 'uid-new'],
    }),
    validateTask({
      id: 'task_global', name: '全局任务', enabled: true,
      trigger: { type: 'manual' }, schedule: { type: 'daily', time: '10:00' }, steps: [],
    }),
    validateTask({
      id: 'task_new', name: '新账号任务', enabled: true,
      trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [],
      [ACCOUNT_SCOPE_KEY]: ['uid-new'],
    }),
  ];
  writeAutomations(dataDir, tasks);
}

function withoutScope(task) {
  const { [ACCOUNT_SCOPE_KEY]: scope, ...rest } = task;
  return rest;
}

test('切号移动任务归属：只改范围，id、状态与历史原样保留', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  const before = readAutomations(dataDir);

  const result = moveAutomationsToAccount(dataDir, 'uid-new');
  assert.equal(result.moved, 2);
  assert.equal(result.total, 4);

  const after = readAutomations(dataDir);
  assert.equal(after.length, before.length, '移动不是复制，任务数量必须不变');
  assert.deepEqual(after.map((task) => task.id), before.map((task) => task.id));

  const byId = new Map(after.map((task) => [task.id, task]));
  for (const task of before) {
    const next = byId.get(task.id);
    assert.ok(next, '任务 ' + task.id + ' 不能被丢弃');
    const scope = next[ACCOUNT_SCOPE_KEY];
    if (task[ACCOUNT_SCOPE_KEY] && task[ACCOUNT_SCOPE_KEY].length) {
      assert.deepEqual(scope, ['uid-new'], '带范围的任务必须整体归到新账号：' + task.id);
    } else {
      assert.equal(scope, undefined, '历史全局任务不能被凭空绑定账号：' + task.id);
    }
    assert.deepEqual(withoutScope(next), withoutScope(task), 'id、状态、历史与其它字段必须保留：' + task.id);
  }
});

test('重复切号是幂等的：不会重复迁移或生成第二份任务', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  moveAutomationsToAccount(dataDir, 'uid-new');
  const once = readAutomations(dataDir);

  const again = moveAutomationsToAccount(dataDir, 'uid-new');
  assert.equal(again.moved, 0);
  assert.deepEqual(readAutomations(dataDir), once);

  // 已有的定时任务同步逻辑在迁移之后仍然幂等：不会新增任务，也不会把归属改回旧账号。
  const syncFirst = syncAutomationsToAccount(dataDir, 'uid-old', 'uid-new');
  const syncSecond = syncAutomationsToAccount(dataDir, 'uid-old', 'uid-new');
  assert.equal(syncSecond.copied, 0);
  assert.equal(syncFirst.copied, 1, '只有历史全局任务沿用原有同步语义');
  assert.equal(syncFirst.skipped, 0, '已归到新账号的任务不能被同步再次改动');
  const synced = readAutomations(dataDir);
  assert.equal(synced.length, once.length);
  assert.equal(new Set(synced.map((task) => task.id)).size, synced.length, '任务 id 不得重复');
  assert.deepEqual(
    synced.find((task) => task.id === 'task_old')[ACCOUNT_SCOPE_KEY],
    ['uid-new'],
    '迁移后的任务不能被同步改回旧账号'
  );
});

test('缺少目标账号时不做任何改动', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  const before = readAutomations(dataDir);
  assert.equal(moveAutomationsToAccount(dataDir, '').moved, 0);
  assert.deepEqual(readAutomations(dataDir), before);
});

test('daemon 切号分支：仅在共享池开启时迁移任务归属', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const helper = source.match(/function migrateAutomationOwnership\(targetUid\) \{[\s\S]*?\n\}/);
  assert.ok(helper, 'migrateAutomationOwnership 必须存在');
  assert.match(helper[0], /if \(!sharedSessionPoolEnabled\(\)\) return null;/);
  assert.match(helper[0], /moveAutomationsToAccount\(DATA_DIR, targetUid\)/);
  // WorkBuddy 有 CDP 时在确认回调里调用，无 CDP 时直接调用；CodeDaddy 分支调用一次。
  assert.equal((source.match(/migrateAutomationOwnership\(uid\);/g) || []).length, 3);
  // 原生（CodeDaddy）分支必须与 WorkBuddy 分支一致：临时切号不得改写任务归属。
  const nativeTail = nativeSwitchTail(source);
  assert.match(nativeTail, /if \(!options\.skipSessionMigration\) migrateAutomationOwnership\(uid\);/);
  // WorkBuddy 分支：迁移调用位于 skipSessionMigration 守卫之内，与原生分支一致。
  const wbStart = source.indexOf('if (sharedSessionPoolEnabled() && !options.skipSessionMigration) {');
  const wbEnd = source.indexOf('ownershipMigration.enqueue(uid);', wbStart);
  assert.ok(wbStart > 0 && wbEnd > wbStart, 'WorkBuddy 分支的迁移守卫必须可定位');
  assert.match(source.slice(wbStart, wbEnd), /migrateAutomationOwnership\(uid\);/);
});

// 原生分支尾部的真实守卫代码：把它原样放进沙箱执行，验证 skipSessionMigration 时
// 不会调用迁移，而不是只做源码文本断言。
function nativeSwitchTail(source) {
  const start = source.indexOf('// 按账号范围临时切号（skipSessionMigration）');
  assert.ok(start > 0, '原生分支必须写明临时切号不改任务归属');
  const end = source.indexOf('return {', start);
  assert.ok(end > start);
  return source.slice(start, end);
}

function runNativeSwitchTail(options) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const tail = nativeSwitchTail(source);
  const migrated = [];
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    '(function (options, uid, migrateAutomationOwnership, noteAccountSwitchWatermark, switchStartedAt) {\n' + tail +
      '\n})(options, uid, migrateAutomationOwnership, noteAccountSwitchWatermark, switchStartedAt);',
    Object.assign(sandbox, {
      options,
      uid: 'uid-temp',
      migrateAutomationOwnership: (uid) => migrated.push(uid),
      noteAccountSwitchWatermark: () => {},
      switchStartedAt: Date.now(),
    })
  );
  return migrated;
}

test('共享池 + 账号未知 + scoped 任务临时切号：任务归属不变，恢复后仍可见可调度', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  const before = readAutomations(dataDir).find((task) => task.id === 'task_old');
  assert.deepEqual(before[ACCOUNT_SCOPE_KEY], ['uid-old']);

  // 调度器在账号上下文未知时选择 scoped 任务的目标账号并临时切号。
  const task = readAutomations(dataDir).find((item) => item.id === 'task_old');
  const decision = selectScheduledTaskAccount(task, '', [
    { uid: 'uid-old', authValid: true, isPrimary: true },
  ]);
  assert.equal(decision.uid, 'uid-old');
  assert.equal(decision.switched, true);
  assert.equal(decision.reason, 'account-context-unknown');

  // 临时切号走 skipSessionMigration：真实守卫代码不得触发归属迁移。
  assert.deepEqual(runNativeSwitchTail({ skipSessionMigration: true }), []);
  // 用户显式切号仍然迁移。
  assert.deepEqual(runNativeSwitchTail({}), ['uid-temp']);

  // 恢复登录后：任务仍归属原账号、可见、可调度（模拟显式切号不会发生在临时路径）。
  const after = readAutomations(dataDir).find((item) => item.id === 'task_old');
  assert.deepEqual(after[ACCOUNT_SCOPE_KEY], ['uid-old'], '临时切号不能永久改写任务归属');
  assert.equal(taskVisibleToAccount(after, 'uid-old'), true);
  assert.equal(taskVisibleToAccount(after, 'uid-temp'), false);
  const restored = selectScheduledTaskAccount(after, 'uid-old', []);
  assert.deepEqual(
    { uid: restored.uid, switched: restored.switched, reason: restored.reason },
    { uid: 'uid-old', switched: false, reason: '' },
    '恢复登录后原账号继续调度该任务'
  );
});
