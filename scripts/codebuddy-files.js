'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const identityKeys = new Set(['conversationId','sessionId','conversation_id','session_id','ownerConversationId']);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

// CodeBuddy's extension owns per-account history trees. Expose their files in
// the existing archive/snapshot vocabulary so panel and sync transactions stay
// shared; never synthesize an empty WorkBuddy transcript for a native session.
function createCodeBuddyFiles({root, sync, resolveAccountUid = uid => uid, journalPath: configuredJournalPath, indexLockTimeoutMs, indexLockStaleMs}) {
  // CodeBuddy 的 HistoryManager 用目录锁保护工作区索引。进程被重启/终止时锁
  // 目录会残留：此时直接 mkdir 永远 EEXIST，切回账号/归属迁移会一直失败。
  // 过期锁按 mtime 判定（官方锁每 5 秒续期，20 秒未续期即视为死锁）并回收；
  // 正常占用则短暂轮询等待，超时给出可重试的明确错误，而不是裸 EEXIST。
  const INDEX_LOCK_TIMEOUT_MS = Number.isFinite(indexLockTimeoutMs) ? Math.max(0, indexLockTimeoutMs) : 20000;
  const INDEX_LOCK_STALE_MS = Number.isFinite(indexLockStaleMs) ? Math.max(1, indexLockStaleMs) : 20000;
  const rows = new Map();
  function parseIndex(text) {
    try { return JSON.parse(text); } catch (_) { throw Error('CodeBuddy 会话索引格式不兼容'); }
  }
  function register(row) {
    if (row) row = {...row, user_id: resolveAccountUid(row.user_id)};
    if (!row || !validId(row.id) || !validId(row.user_id) || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) throw Error('CodeBuddy 会话归属或工作区无效');
    rows.set(row.id, row);
  }
  function bases(id) {
    const row=rows.get(id);
    if(!row) throw Error('未找到 CodeBuddy 会话归属');
    const workspace=crypto.createHash('md5').update(path.normalize(row.cwd)).digest('hex');
    const base=[row.user_id,'CodeBuddyIDE',row.user_id];
    return [
      ['workspace/sessions', [...base,'history',workspace,id].join('/')],
      ['tasks', [...base,'plan-task',workspace,id].join('/')],
      ['file-history', [...base,'check-point',workspace,id].join('/')],
      ['codebuddy-file-tree', [...base,'file-tree',workspace,id].join('/')],
    ];
  }
  function safe(relative) {
    const parts=relative.split('/');
    if(parts.some(p=>!p || p==='.' || p==='..' || /[\\\x00]/.test(p))) throw Error('无效的会话文件路径');
    let target=path.resolve(root);
    for(const part of parts) {
      target=path.join(target,part);
      try {if(fs.lstatSync(target).isSymbolicLink()) throw Error('会话目录包含符号链接');}
      catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return target;
  }
  function relativeFor(key,id) {
    for(const [prefix,relative] of bases(id)) {
      const lead=prefix+'/__session__/';
      if(key.startsWith(lead)) return relative+'/'+key.slice(lead.length);
    }
    throw Error('CodeBuddy 会话归档格式不兼容');
  }
  function normalize(value,aliases) {
    if(Array.isArray(value)) return value.map(v=>normalize(v,aliases));
    if(value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,identityKeys.has(k)&&aliases.includes(value[k])?'__session__':normalize(value[k],aliases)]));
    return value;
  }
  function snapshot(_root,id,aliases=[]) {
    const known=Array.from(new Set([id,...aliases])), files=new Map();let totalBytes=0;
    function visit(relative,key) {
      const file=safe(relative);let stat;
      try{stat=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return;throw e;}
      if(stat.isDirectory()) {for(const name of fs.readdirSync(file).sort()) {
        if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
        visit(relative+'/'+name,key+'/'+name);
      }return;}
      if(!stat.isFile())throw Error('不支持的会话文件类型');
      const bytes=fs.readFileSync(file),after=fs.statSync(file);
      if(bytes.length!==stat.size || stat.mtimeMs!==after.mtimeMs || stat.ctimeMs!==after.ctimeMs)throw Error('会话文件正在变化');
      let semantic=hash(bytes);
      if(key.startsWith('workspace/sessions/') && file.endsWith('.json')) {
        let json;try{json=JSON.parse(bytes);}catch{throw Error('CodeBuddy 会话文件未写完或已损坏');}
        semantic=hash(JSON.stringify(normalize(json,known)));
      }
      files.set(key,{relative,sourcePath:file,bytes,hash:hash(bytes),semantic,size:stat.size,mode:stat.mode&0o777,mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs});totalBytes+=stat.size;
    }
    for(const [prefix,relative] of bases(id)) visit(relative,prefix+'/__session__');
    const indexKey='workspace/sessions/__session__/index.json',indexFile=files.get(indexKey);
    let records=null;
    if(indexFile) {
      const index=JSON.parse(indexFile.bytes);
      if(!Array.isArray(index.messages))throw Error('CodeBuddy 消息索引格式不兼容');
      records=index.messages.map(entry=>{
        if(!validId(entry.id))throw Error('CodeBuddy 消息标识无效');
        const file=files.get('workspace/sessions/__session__/messages/'+entry.id+'.json');
        if(!file)throw Error('CodeBuddy 会话缺少消息文件');
        return file.semantic;
      });
      if(!records.length)throw Error('会话消息文件没有消息，未同步');
    } else if(files.size) throw Error('CodeBuddy 会话缺少消息索引');
    const result={root:path.resolve(root),id,aliases:known,files,totalBytes,records,transcriptKey:indexFile?indexKey:null};
    result.reread=()=>snapshot(null,id,known);
    result.resolveRelative=key=>relativeFor(key,id);
    result.rewriteBytes=(key,file,target)=>{
      if(!key.startsWith('workspace/sessions/') || !key.endsWith('.json')) return null;
      const rewrite=value=>{
        if(Array.isArray(value))return value.map(rewrite);
        if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,identityKeys.has(k)&&known.includes(v)?target.id:rewrite(v)]));
        return value;
      };
      return Buffer.from(JSON.stringify(rewrite(JSON.parse(file.bytes))));
    };
    return result;
  }
  async function fileMarkers(id) {
    const markers=[];let totalBytes=0;
    async function visit(relative) {
      const file=safe(relative);let stat;
      try {stat=await fs.promises.lstat(file);}catch(error){if(error.code==='ENOENT')return;throw error;}
      if(stat.isSymbolicLink())throw Error('会话目录包含符号链接');
      markers.push([relative,stat.size,stat.mtimeMs,stat.ctimeMs]);
      if(stat.isDirectory()) {
        for(const name of (await fs.promises.readdir(file)).sort()) {
          if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
          await visit(relative+'/'+name);
        }
      } else if(stat.isFile())totalBytes+=stat.size;
      else throw Error('不支持的会话文件类型');
    }
    for(const [,relative] of bases(id))await visit(relative);
    return {totalBytes,fingerprint:hash(JSON.stringify(markers))};
  }
  // CodeDaddy keeps each conversation's request log inside the owning account's
  // history tree. Statistics read that tree instead of the live session
  // registry: a conversation deleted in the client keeps its files, and history
  // left by an older install has no session record at all — both still hold real
  // token usage that must not vanish from a day's totals. The owning directory
  // names the account, so an unregistered session stays attributed.
  // Walking a large history costs ~150ms, so the last index is reused briefly:
  // range switches and re-opens within the window stay instant, while the
  // panel's refresh button passes {refresh:true} to re-walk and always sees a
  // session that just finished. File contents are still re-checked by
  // token-stats through mtime/size, this window only caches the file list.
  const TOKEN_INDEX_TTL_MS = 15000;
  let tokenIndex = null;
  function tokenOptions(options={}) {
    const excludedOwners = new Set((Array.isArray(options.excludeOwners) ? options.excludeOwners : [])
      .map(value => String(value || '').trim()).filter(validId));
    const excludedKey = [...excludedOwners].sort().join('\0');
    if (!options.refresh && tokenIndex && tokenIndex.excludedKey === excludedKey &&
        Date.now() - tokenIndex.at < TOKEN_INDEX_TTL_MS) return tokenIndex.value;
    const files=[],owners=new Map(),accounts={};
    function directories(dir) {
      try {return fs.readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&!entry.isSymbolicLink());}
      catch(_) {return [];}
    }
    for(const owner of directories(root)) {
      if(!validId(owner.name))continue;
      if(excludedOwners.has(owner.name))continue;
      const history=path.join(root,owner.name,'CodeBuddyIDE',owner.name,'history');
      for(const workspace of directories(history)) {
        const base=path.join(history,workspace.name);
        for(const session of directories(base)) {
          if(!validId(session.name))continue;
          const file=path.join(base,session.name,'index.json');
          if(!fs.existsSync(file))continue;
          files.push(file);owners.set(file,session.name);accounts[session.name]=owner.name;
        }
      }
    }
    const value = {files,source:'local-codebuddy-requests',sessionAccounts:accounts,
      sourceSession:file=>owners.get(file) || '',
      readRecords:text=>{const index=parseIndex(text);return Array.isArray(index.requests)?index.requests:[];}};
    tokenIndex = {at:Date.now(),excludedKey,value};
    return value;
  }
  function collect(id) {
    return [...snapshot(null,id).files].map(([key,file])=>({path:key.replace('/__session__/','/'+id+'/'),source:file.sourcePath,size:file.size}));
  }
  async function restore(archive,newId,staged) {
    const oldId=String(archive.record?.id || '');if(!validId(oldId))throw Error('会话归档 ID 无效');
    const targets=new Set();const written=[];
    try {
      for(const entry of archive.files || []) {
        if(typeof entry.path!=='string')throw Error('会话归档路径无效');
        const key=entry.path.replace('/'+oldId+'/','/__session__/');
        const target=safe(relativeFor(key,newId));
        if(targets.has(target))throw Error('会话归档路径重复');targets.add(target);
        fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
        if(staged)await fs.promises.copyFile(entry.source,target,fs.constants.COPYFILE_EXCL);
        else {
          if(typeof entry.data!=='string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.data))throw Error('会话归档数据无效');
          await fs.promises.writeFile(target,Buffer.from(entry.data,'base64'),{flag:'wx',mode:0o600});
        }
        written.push(target);await fs.promises.chmod(target,0o600);
        if(key.startsWith('workspace/sessions/') && key.endsWith('.json')) {
          const rewrite=value=>{
            if(Array.isArray(value))return value.map(rewrite);
            if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,identityKeys.has(k)&&v===oldId?newId:rewrite(v)]));
            return value;
          };
          let json;try{json=JSON.parse(await fs.promises.readFile(target,'utf8'));}catch{throw Error('CodeBuddy 会话归档格式不兼容');}
          await fs.promises.writeFile(target,JSON.stringify(rewrite(json)),{mode:0o600});
        }
      }
      snapshot(null,newId);
    }catch(e){for(const file of written)await fs.promises.unlink(file).catch(()=>{});throw e;}
  }
  function indexLockError() {
    const error = new Error('工作区会话索引正在更新，请稍后重试');
    error.code = 'CODEBUDDY_INDEX_LOCKED';
    return error;
  }
  function indexLockExpired(lock) {
    let stat;
    try { stat = fs.statSync(lock); } catch (error) { return !error || error.code === 'ENOENT'; }
    return Date.now() - stat.mtimeMs > INDEX_LOCK_STALE_MS;
  }
  function tryTakeIndexLock(lock) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.mkdirSync(lock, {mode:0o700}); return true; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!indexLockExpired(lock)) return false;
        try { fs.rmdirSync(lock); } catch (_) { return false; }
      }
    }
    return false;
  }
  async function takeIndexLock(lock) {
    const deadline = Date.now() + INDEX_LOCK_TIMEOUT_MS;
    for (;;) {
      if (tryTakeIndexLock(lock)) return;
      if (Date.now() >= deadline) throw indexLockError();
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  function releaseIndexLock(lock) {
    try { fs.rmdirSync(lock); } catch (_) {}
  }
  async function publish(id,sourceId,metadata) {
    const row=rows.get(id);if(!row)throw Error('未找到会话归属');
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    fs.mkdirSync(path.dirname(indexFile),{recursive:true,mode:0o700});
    // Match the official proper-lockfile directory lock; never replace a
    // workspace index while its HistoryManager is updating it.
    const lock=indexFile+'.lock';
    await takeIndexLock(lock);
    let created;
    try {
      let index={conversations:[],current:''};
      if(fs.existsSync(indexFile)) index=parseIndex(fs.readFileSync(indexFile,'utf8'));
      if(!Array.isArray(index.conversations))throw Error('工作区会话索引格式不兼容');
      if(index.conversations.some(c=>c.id===id))return async()=>{};
      let original=metadata;
      if(!original && sourceId && rows.has(sourceId)) {
        const sourceIndex=safe(path.posix.dirname(bases(sourceId)[0][1])+'/index.json');
        if(fs.existsSync(sourceIndex)) original=parseIndex(fs.readFileSync(sourceIndex,'utf8')).conversations?.find(c=>c.id===sourceId);
      }
      const now=new Date().toISOString();
      created={...original,id,type:original?.type || 'craft',name:row.custom_title || row.title || original?.name || '',createdAt:original?.createdAt || now,lastMessageAt:original?.lastMessageAt || now,originalId:id};
      index.conversations.push(created);
      const temp=indexFile+'.codedaddy-'+crypto.randomUUID();
      try{fs.writeFileSync(temp,JSON.stringify(index),{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
    }finally{releaseIndexLock(lock);}
    return async()=>{
      await takeIndexLock(lock);
      try{const index=parseIndex(fs.readFileSync(indexFile,'utf8'));const i=index.conversations.findIndex(c=>c.id===id && JSON.stringify(c)===JSON.stringify(created));
        if(i>=0){index.conversations.splice(i,1);const temp=indexFile+'.codedaddy-'+crypto.randomUUID();fs.writeFileSync(temp,JSON.stringify(index),{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);}
      }finally{releaseIndexLock(lock);}
    };
  }
  function stripIndexEntry(indexFile,id) {
    const before=fs.readFileSync(indexFile,'utf8');const index=parseIndex(before);
    if(!Array.isArray(index.conversations))throw Error('工作区会话索引格式不兼容');
    index.conversations=index.conversations.filter(c=>c.id!==id);
    if(index.current===id)index.current='';
    const after=JSON.stringify(index);const temp=indexFile+'.codedaddy-'+crypto.randomUUID();
    fs.writeFileSync(temp,after,{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);
    return {before,after};
  }
  function restoreIndexEntry(indexFile,before,after) {
    if(fs.readFileSync(indexFile,'utf8')!==after)throw Error('会话索引已变化，恢复未确认');
    const temp=indexFile+'.codedaddy-'+crypto.randomUUID();fs.writeFileSync(temp,before,{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);
  }
  async function removeIndex(id) {
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    if(!fs.existsSync(indexFile))return ()=>{};
    const lock=indexFile+'.lock';
    await takeIndexLock(lock);
    let removed;
    try { removed=stripIndexEntry(indexFile,id); } finally {releaseIndexLock(lock);}
    return async()=>{
      await takeIndexLock(lock);
      try {restoreIndexEntry(indexFile,removed.before,removed.after);} finally {releaseIndexLock(lock);}
    };
  }
  function removeIndexSync(id) {
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    if(!fs.existsSync(indexFile))return;
    const lock=indexFile+'.lock';
    if(!tryTakeIndexLock(lock))throw indexLockError();
    try {stripIndexEntry(indexFile,id);} finally {releaseIndexLock(lock);}
  }
  const journalPath = configuredJournalPath ? path.resolve(configuredJournalPath) : path.join(root, '.codedaddy-migration.json');
  function saveJournal(journal) {
    if (!journal) return;
    journal.updatedAt = Date.now();
    const temporary = journalPath + '.' + crypto.randomUUID() + '.tmp';
    fs.mkdirSync(path.dirname(journalPath), {recursive:true, mode:0o700});
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(journal));
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, journalPath);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  function readJournal() {
    if (!fs.existsSync(journalPath)) return null;
    return parseIndex(fs.readFileSync(journalPath, 'utf8'));
  }
  function recoveryError(message, journal) {
    const error = new Error(message + '；迁移状态已保存，请先恢复');
    error.code = 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED';
    error.journalPath = journalPath;
    error.outcomes = journal.records.map(record=>({id:record.id, status:record.outcome || 'unknown'}));
    return error;
  }
  function inspectMigration() {
    if (!fs.existsSync(journalPath)) return {recoveryRequired:false, outcomes:[]};
    const journal = readJournal();
    const outcomes = journal.records.map(record=>({id:record.id, status:record.outcome || 'unknown'}));
    const recoveryRequired = journal.records.some(record=>!record.outcome || record.outcome==='unknown');
    return {recoveryRequired, outcomes, journalPath,
      reason:recoveryRequired ? 'catalog 提交结果未知，等待核对' : '迁移恢复未完成'};
  }
  async function recoverMigrations(reconcile) {
    const journal = readJournal();
    if (!journal) return {recovered:0, outcomes:[]};
    let outcomes = journal.records.map(record=>({id:record.id, status:record.outcome || 'unknown'}));
    if (outcomes.some(item=>item.status==='unknown') && typeof reconcile === 'function') {
      outcomes = await reconcile(journal.records.map(record=>({id:record.id,
        userId:record.after.userId, fromUserId:record.before.userId}))) || outcomes;
    }
    const byId = new Map(outcomes.map(item=>[String(item.id), item.status]));
    let recovered = 0;
    for (const record of journal.records.reverse()) {
      let status = byId.get(record.id) || 'unknown';
      // 没有发生任何文件搬移的未知记录：会话正文从未离开原目录，唯一不确定
      // 的是 catalog 归属。按未提交结算可清掉可能写入目标账号的索引，避免
      // 一条早已不存在的会话把整个共享池永久卡在 recoveryRequired。
      if (status === 'unknown' && (!record.moves || record.moves.length === 0)) {
        status = 'not_committed';
      }
      record.outcome = status;
      if (status === 'unknown') continue;
      if (status === 'committed') {
        for (const move of record.moves) {
          if (move.moved && !fs.existsSync(safe(move.target))) throw recoveryError('已提交会话正文缺失', journal);
        }
        if (!record.targetPublished) {
          register(record.after);
          await publish(record.id, null, record.metadata);
          record.targetPublished = true;
        }
      } else if (status === 'not_committed') {
        if (record.targetPublished) {
          register(record.after); await removeIndex(record.id);
          record.targetPublished = false;
        }
        for (const move of [...record.moves].reverse()) {
          if (!move.moved) continue;
          const source=safe(move.source),target=safe(move.target);
          if (fs.existsSync(target)) {
            if (fs.existsSync(source)) throw recoveryError('迁移目录状态冲突', journal);
            fs.mkdirSync(path.dirname(source), {recursive:true, mode:0o700});
            fs.renameSync(target, source);
          } else if (fs.existsSync(source)) {
            move.moved = false;
          } else throw recoveryError('迁移目录缺失', journal);
          move.moved = false;
        }
        if (record.sourceIndexExisted) {
          register(record.before);
          await publish(record.id, null, record.metadata);
        }
      }
      recovered++;
    }
    if (journal.records.every(record => record.outcome && record.outcome !== 'unknown')) {
      fs.unlinkSync(journalPath);
    } else saveJournal(journal);
    return {recovered, outcomes};
  }
  async function commit(changes,write,options={}) {
    const moving = changes.filter(change=>change.before && change.after && change.before.userId!==change.after.userId);
    if (moving.length && fs.existsSync(journalPath)) throw recoveryError('存在未恢复的会话迁移', readJournal());
    const undo=[];
    const journal = moving.length ? {version:1, records:moving.map(change=>({
      id:change.id, before:{...change.before,id:change.id,user_id:change.before.userId,cwd:change.before.cwd},
      after:{...change.after,id:change.id,user_id:change.after.userId,cwd:change.after.cwd},
      metadata:null, sourceIndexExisted:false, targetPublished:false, moves:[], outcome:null,
    }))} : null;
    const byId = new Map(journal ? journal.records.map(record=>[record.id,record]) : []);
    let writeStarted = false;
    // recoverMigrations 已经完成回滚/发布时，外层不能再执行一次 undo，
    // 否则第二次 rename 会因目录已恢复而失败，被误报成「迁移回滚未确认」。
    let settled = false;
    try {
      if (journal) saveJournal(journal);
      for(const change of changes) {
        if(!change.before || !change.after || change.before.userId===change.after.userId)continue;
        const before={...change.before,id:change.id,user_id:change.before.userId,cwd:change.before.cwd};
        const after={...change.after,id:change.id,user_id:change.after.userId,cwd:change.after.cwd};
        const record = byId.get(change.id);
        register(before);const sourceBases=bases(change.id);
        const sourceIndex=safe(path.posix.dirname(sourceBases[0][1])+'/index.json');
        let metadata;
        if(fs.existsSync(sourceIndex))metadata=parseIndex(fs.readFileSync(sourceIndex,'utf8')).conversations?.find(c=>c.id===change.id);
        if (record) { record.metadata = metadata || null; record.sourceIndexExisted = !!metadata; saveJournal(journal); }
        const restoreIndex=await removeIndex(change.id);undo.push(restoreIndex);
        register(after);undo.push(()=>register(before));const targets=bases(change.id);
        for(let i=0;i<sourceBases.length;i++) {
          const source=safe(sourceBases[i][1]),target=safe(targets[i][1]);
          if(!fs.existsSync(source))continue;
          if(fs.existsSync(target))throw Error('目标账号已有同名会话文件，未覆盖');
          fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
          fs.renameSync(source,target);undo.push(()=>fs.renameSync(target,source));
          if (record) { record.moves.push({source:path.relative(root,source).split(path.sep).join('/'),
            target:path.relative(root,target).split(path.sep).join('/'),moved:true}); saveJournal(journal); }
        }
        undo.push(await publish(change.id,null,metadata));
        if (record) { record.targetPublished = true; saveJournal(journal); }
      }
      let result;
      try { writeStarted = true; result = await write(); }
      catch (error) {
        if (!journal) throw error;
        let outcomes;
        try {
          if (typeof options.reconcile !== 'function') throw new Error('无归属核对入口');
          outcomes = await options.reconcile(journal.records);
        } catch (_) { throw recoveryError('catalog 写入结果未知', journal); }
        const uncertain = !outcomes || outcomes.length !== journal.records.length || outcomes.some(item=>!['committed','not_committed'].includes(item.status));
        if (uncertain) throw recoveryError('catalog 写入结果未知', journal);
        error.migrationOutcomes = outcomes;
        throw error;
      }
      if (result && result.migrationError) {
        for (const record of journal ? journal.records : []) {
          const outcome = result.outcomes?.find(item=>String(item.id)===String(record.id));
          record.outcome = outcome ? outcome.status : 'unknown';
        }
        saveJournal(journal);
        const recovered = await recoverMigrations(options.reconcile);
        if (recovered.outcomes.some(item=>item.status==='unknown')) {
          throw recoveryError('部分会话迁移结果未知', journal);
        }
        settled = true;
        throw Object.assign(new Error(result.error || 'CodeBuddy 未确认会话归属迁移'), {code:'CODEBUDDY_MIGRATION_FAILED', outcomes:result.outcomes});
      }
      if (journal) fs.unlinkSync(journalPath);
      return result;
    } catch(error) {
      if (error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED') throw error;
      if (settled) throw error;
      // Only a proven not-committed catalog can be rolled back blindly. Unknown
      // outcomes keep the moved files and journal for explicit reconciliation.
      const proven = !writeStarted || (error.migrationOutcomes && error.migrationOutcomes.every(item=>item.status==='not_committed'));
      if (journal && fs.existsSync(journalPath) && !proven && error.code !== 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED') throw recoveryError('迁移未完成，禁止盲目回滚', journal);
      let failed=false;
      for(const restore of undo.reverse()) {try {await restore();}catch(_){failed=true;}}
      if (failed) throw recoveryError('迁移回滚未确认', journal);
      if (journal && fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
      throw error;
    }
  }
  async function deleteSessions(ids,write) {
    const undo=[],staged=[];
    try {
      for(const id of ids) {
        undo.push(await removeIndex(id));
        for(const [,relative] of bases(id)) {
          const original=safe(relative);
          if(!fs.existsSync(original))continue;
          const temporary=original+'.codedaddy-delete-'+crypto.randomUUID();
          fs.renameSync(original,temporary);staged.push(temporary);
          undo.push(()=>fs.renameSync(temporary,original));
        }
      }
      await write();
    } catch(error) {
      let failed=false;
      for(const restore of undo.reverse()) {try {await restore();}catch(_){failed=true;}}
      if(failed)throw Error('会话删除失败，文件恢复未确认');
      throw error;
    }
    // Metadata has committed. Cleanup failure must not roll back only the files.
    for(const file of staged)await fs.promises.rm(file,{recursive:true,force:true}).catch(()=>{});
    return staged.length;
  }
  function remove(id) {removeIndexSync(id);let count=0;for(const [,relative] of bases(id)){const file=safe(relative);if(fs.existsSync(file)){fs.rmSync(file,{recursive:true});count++;}}return count;}
  return {register,collect,tokenOptions,restore,remove,snapshot,publish,commit,deleteSessions,recoverMigrations,inspectMigration,
    get journalPath(){return journalPath;},
    sync:{...sync,readSnapshot:snapshot,readSnapshotAsync:async(...args)=>snapshot(...args),
      readSessionSizes:async(_root,ids)=>{const result=new Map();for(const id of ids){try{result.set(id,(await fileMarkers(id)).totalBytes);}catch{result.set(id,null);}}return result;},
      readSessionFingerprintAsync:async(_root,id)=>(await fileMarkers(id)).fingerprint,
      readSessionQuickFingerprintAsync:async(_root,id)=>(await fileMarkers(id)).fingerprint,
    },
  };
}
module.exports={createCodeBuddyFiles};
