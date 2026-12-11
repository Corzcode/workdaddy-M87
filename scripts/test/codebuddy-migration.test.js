'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const {writeSessionBusChanges, reconcileSessionMigrations} = require('../codebuddy-native');
const {createCodeBuddyFiles} = require('../codebuddy-files');
const {createCodeBuddySessionStore} = require('../codebuddy-session-store');

function fixture(t, options={}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-migration-'));
  t.after(()=>fs.rmSync(root, {recursive:true, force:true}));
  const files = createCodeBuddyFiles({root, sync:{}, journalPath:path.join(root, 'state', 'migration.json'), ...options});
  const workspaceHash = crypto.createHash('md5').update(path.normalize(path.join(root, 'workspace'))).digest('hex');
  for (const id of ['one', 'two']) {
    files.register({id, user_id:'old', cwd:path.join(root, 'workspace')});
    const workspace = path.join(root, 'old', 'CodeBuddyIDE', 'old', 'history', workspaceHash);
    fs.mkdirSync(workspace, {recursive:true});
    for (const kind of ['history', 'plan-task', 'check-point', 'file-tree']) {
      const dir = kind === 'history' ? path.join(workspace, id) : path.join(root, 'old', 'CodeBuddyIDE', 'old', kind, id);
      fs.mkdirSync(dir, {recursive:true});
      fs.writeFileSync(path.join(dir, 'body.json'), JSON.stringify({id, owner:'old', kind}));
    }
    fs.writeFileSync(path.join(workspace, 'index.json'), JSON.stringify({conversations:[{id, name:id}], current:id}));
  }
  const change = id=>({id, before:{userId:'old', cwd:path.join(root, 'workspace')}, after:{userId:'new', cwd:path.join(root, 'workspace')}});
  return {root, files, change, workspaceHash};
}

function catalogFor(rows, options={}) {
  const state = new Map(rows.map(row=>[row.id, {...row}]));
  let calls = 0;
  const catalog = {
    db:{all:async()=>[...state.values()].map(row=>({...row}))},
    withImmediateTransaction:async fn=>{
      const copy = new Map([...state].map(([id,row])=>[id, {...row}]));
      try {
        const result = await fn({run:async(_sql, params)=>{
          calls++;
          if (options.failAt === calls) throw new Error('disk failure');
          const row = state.get(params[2]);
          if (!row || row.deleted_at != null) return {changes:0};
          row.user_id = params[0]; return {changes:1};
        }});
        if (options.partialCommit) {
          for (const [id, row] of copy) if (state.get(id).user_id !== row.user_id) state.set(id, row);
        }
        return result;
      } catch (error) {
        if (!options.partialCommit) {
          state.clear(); for (const [id,row] of copy) state.set(id,row);
        }
        throw error;
      }
    },
    getVersion:async()=>1,
  };
  return {state, service:{catalog:async()=>catalog, broadcastCatalogInvalidation(){}, _runtimeOverlay:null}};
}

test('catalog 写入失败重新读取后明确未提交', async()=>{
  const {service} = catalogFor([{id:'one', user_id:'old', deleted_at:null}], {failAt:1});
  const result = await writeSessionBusChanges.call(service, [{id:'one', before:{userId:'old'}, after:{userId:'new'}}]);
  assert.equal(result.migrationError, true);
  assert.deepEqual(result.outcomes, [{id:'one', status:'not_committed'}]);
});

test('catalog 已提交但响应丢失时重新读取明确已提交', async()=>{
  const {service, state} = catalogFor([{id:'one', user_id:'old', deleted_at:null}]);
  const result = await writeSessionBusChanges.call(service, [{id:'one', before:{userId:'old'}, after:{userId:'new'}}]);
  assert.deepEqual(result.outcomes, [{id:'one', status:'committed'}]);
  assert.equal(state.get('one').user_id, 'new');
  assert.deepEqual(await reconcileSessionMigrations.call(service, [{id:'one', fromUserId:'old', userId:'new'}]),
    [{id:'one', status:'committed'}]);
});

test('批量异常部分提交逐项分类，已提交项不回滚', async()=>{
  const rows = [{id:'one', user_id:'old', deleted_at:null}, {id:'two', user_id:'old', deleted_at:null}];
  const {service, state} = catalogFor(rows, {partialCommit:true, failAt:2});
  const changes = rows.map(row=>({id:row.id, before:{userId:'old'}, after:{userId:'new'}}));
  const result = await writeSessionBusChanges.call(service, changes);
  assert.deepEqual(result.outcomes, [{id:'one', status:'committed'}, {id:'two', status:'not_committed'}]);
  assert.equal(state.get('one').user_id, 'new');
  assert.equal(state.get('two').user_id, 'old');
});

test('文件阶段批量失败在 catalog 写入前完整回滚', async t=>{
  const {files, root, change, workspaceHash} = fixture(t);
  const target = path.join(root, 'new', 'CodeBuddyIDE', 'new', 'history', workspaceHash, 'two');
  fs.mkdirSync(target, {recursive:true});
  await assert.rejects(files.commit([change('one'), change('two')], async()=>{throw new Error('must not write');}));
  for (const id of ['one', 'two']) {
    assert.equal(fs.existsSync(path.join(root, 'old', 'CodeBuddyIDE', 'old', 'history', workspaceHash, id)), true, id);
  }
  assert.equal(fs.existsSync(files.journalPath), false);
});

test('CDP 超时不盲目回滚，恢复已提交数据且不重复搬移', async t=>{
  const {files, root, change, workspaceHash} = fixture(t);
  await assert.rejects(files.commit([change('one')], async()=>{
    throw new Error('CodeBuddy 主进程请求超时');
  }), error=>error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(files.journalPath), true);
  assert.deepEqual(files.inspectMigration().outcomes, [{id:'one', status:'unknown'}]);
  assert.equal(files.inspectMigration().recoveryRequired, true);
  assert.equal(fs.existsSync(path.join(root, 'new', 'CodeBuddyIDE', 'new', 'history', workspaceHash, 'one')), true, files.inspectMigration().journalPath);
  await assert.rejects(files.commit([change('one')], async()=>({changed:1})), error=>error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED');
  const recovered = await files.recoverMigrations(async records=>{
    assert.deepEqual(records, [{id:'one', userId:'new', fromUserId:'old'}]);
    return records.map(record=>({id:record.id, status:'committed'}));
  });
  assert.equal(recovered.recovered, 1);
  assert.equal(fs.existsSync(files.journalPath), false);
  assert.equal(files.inspectMigration().recoveryRequired, false);
  await files.recoverMigrations(async()=>{throw new Error('should not run');});
});

test('确认未提交时恢复原目录和索引', async t=>{
  const {files, root, change, workspaceHash} = fixture(t);
  await assert.rejects(files.commit([change('one')], async()=>({
    changed:0, migrationError:true, outcomes:[{id:'one', status:'not_committed'}],
  })), error=>error.code === 'CODEBUDDY_MIGRATION_FAILED');
  assert.equal(fs.existsSync(path.join(root, 'old', 'CodeBuddyIDE', 'old', 'history', workspaceHash, 'one')), true);
  assert.equal(fs.existsSync(files.journalPath), false);
});

test('混合结果保留已提交会话并恢复未提交会话', async t=>{
  const {files, root, change, workspaceHash} = fixture(t);
  await assert.rejects(files.commit([change('one'), change('two')], async()=>({
    changed:0, migrationError:true,
    outcomes:[{id:'one', status:'committed'}, {id:'two', status:'not_committed'}],
  })), error=>error.code === 'CODEBUDDY_MIGRATION_FAILED');
  assert.equal(fs.existsSync(path.join(root, 'new', 'CodeBuddyIDE', 'new', 'history', workspaceHash, 'one')), true, files.inspectMigration().journalPath);
  assert.equal(fs.existsSync(path.join(root, 'old', 'CodeBuddyIDE', 'old', 'history', workspaceHash, 'two')), true);
  assert.equal(fs.existsSync(files.journalPath), false);
});

test('会话存储拒绝未知或部分迁移结果，不确认写入', async()=>{
  for (const saved of [
    {changed:0, migrationError:true, outcomes:[{id:'one', status:'unknown'}]},
    {changed:1, outcomes:[{id:'one', status:'not_committed'}]},
  ]) {
    const store = createCodeBuddySessionStore({readItems:async()=>[{key:'session:one', value:JSON.stringify({conversationId:'one', userId:'old'})}], writeChanges:async()=>saved});
    await assert.rejects(store.run("UPDATE sessions SET user_id = 'new' WHERE id = 'one'"), /未确认|未完全确认/);
  }
});

test('老版会话服务按内存归属核对迁移结果', async()=>{
  const service = {_sessions:new Map([
    ['one', {conversationId:'one', userId:'new'}],
    ['two', {conversationId:'two', userId:'old'}],
  ])};
  const outcomes = await reconcileSessionMigrations.call(service, [
    {id:'one', userId:'new', fromUserId:'old'},
    {id:'two', userId:'new', fromUserId:'old'},
    {id:'gone', userId:'new', fromUserId:'old'},
  ]);
  assert.deepEqual(outcomes.map(item => ({id:item.id, status:item.status})), [
    {id:'one', status:'committed'},
    {id:'two', status:'not_committed'},
    {id:'gone', status:'not_committed'},
  ]);
});

test('没有文件搬移的未知迁移按未提交结算并清除 journal', async t=>{
  const {files, root, change} = fixture(t);
  fs.rmSync(path.join(root, 'old'), {recursive:true, force:true});
  await assert.rejects(files.commit([change('one')], async()=>{
    throw new Error('CodeBuddy 主进程请求超时');
  }), error=>error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(files.journalPath), true);
  const recovered = await files.recoverMigrations(async records=>
    records.map(record=>({id:record.id, status:'unknown'})));
  assert.equal(recovered.recovered, 1);
  assert.equal(fs.existsSync(files.journalPath), false);
  assert.equal(files.inspectMigration().recoveryRequired, false);
});

function workspaceIndex(root, user, workspaceHash) {
  return path.join(root, user, 'CodeBuddyIDE', user, 'history', workspaceHash, 'index.json');
}

test('进程中断残留的过期索引锁会被回收，切回账号不再被 EEXIST 卡死', async t=>{
  const {files, root, change, workspaceHash} = fixture(t);
  const lock = workspaceIndex(root, 'old', workspaceHash) + '.lock';
  fs.mkdirSync(lock);
  const stale = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(lock, stale, stale);
  const result = await files.commit([change('one')], async()=>({changed:1}));
  assert.equal(result.changed, 1);
  assert.equal(fs.existsSync(path.join(root, 'new', 'CodeBuddyIDE', 'new', 'history', workspaceHash, 'one')), true);
  assert.equal(fs.existsSync(lock), false, '过期锁必须被回收，不能继续阻断迁移');
  const index = JSON.parse(fs.readFileSync(workspaceIndex(root, 'new', workspaceHash), 'utf8'));
  assert.equal(index.conversations.some(item=>item.id === 'one'), true, '迁入账号的索引必须发布会话');
});

test('索引锁被正常占用时短暂等待后继续，而不是立刻失败', async t=>{
  const {files, root, change, workspaceHash} = fixture(t);
  const lock = workspaceIndex(root, 'old', workspaceHash) + '.lock';
  fs.mkdirSync(lock);
  const timer = setTimeout(()=>{try{fs.rmdirSync(lock);}catch(_){}}, 400);
  t.after(()=>{clearTimeout(timer);try{fs.rmdirSync(lock);}catch(_){}});
  const result = await files.commit([change('one')], async()=>({changed:1}));
  assert.equal(result.changed, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('索引锁持续占用时返回可重试的明确错误且不搬移文件', async t=>{
  const {files, root, change, workspaceHash} = fixture(t, {indexLockTimeoutMs:250, indexLockStaleMs:60000});
  const lock = workspaceIndex(root, 'old', workspaceHash) + '.lock';
  fs.mkdirSync(lock);
  t.after(()=>fs.rmSync(lock, {recursive:true, force:true}));
  await assert.rejects(files.commit([change('one')], async()=>({changed:1})),
    error=>error.code === 'CODEBUDDY_INDEX_LOCKED' && /稍后重试/.test(error.message));
  assert.equal(fs.existsSync(path.join(root, 'old', 'CodeBuddyIDE', 'old', 'history', workspaceHash, 'one')), true);
  assert.equal(fs.existsSync(files.journalPath), false);
});
