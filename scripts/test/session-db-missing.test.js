'use strict';

// 新装客户端时宿主的会话库可能还没生成（WorkDaddy 的 workbuddy.db、
// CodeDaddy 的 codebuddy.db）。node:sqlite 以只读方式打开不存在的文件只会返回
// “unable to open database file”，面板把它当成“会话加载失败”，用户会以为会话被删光。
// 这里锁定三件事：错误分类、写入时自建目录、面板显示空态而不是报错。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  classifyStatError,
  createSessionDb,
  dbPathState,
  probeDbPath,
  translateDbError,
  SESSION_DB_MISSING,
  SESSION_DB_UNREADABLE,
} = require('../session-db.js');

let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* 老版本 Node 走 CLI 后端 */ }
const hasNodeSqlite = !!(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-session-db-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('只有 ENOENT 算缺少会话库，权限/占用/路径类型错误都算不可读', (t) => {
  const root = tempRoot(t);
  assert.equal(dbPathState(path.join(root, 'not-created-yet.db')), 'missing',
    '只有文件确实不存在才是新装空态');

  const occupied = path.join(root, 'occupied.db');
  fs.mkdirSync(occupied);
  assert.equal(dbPathState(occupied), 'blocked', '路径被目录占用属于不可读');

  const realFs = fs.statSync;
  const withCode = (code) => {
    fs.statSync = () => { const error = new Error(code); error.code = code; throw error; };
    try { return dbPathState(path.join(root, 'x.db')); } finally { fs.statSync = realFs; }
  };
  assert.equal(withCode('ENOTDIR'), 'missing', '父路径不是目录时库不可能存在，属于缺库');
  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'EIO']) {
    assert.equal(withCode(code), 'unreadable', code + ' 必须归类为不可读而不是新装');
  }
});

// 5.2.0.8 的事故：stat 抛任何 errno 都被当成“库不存在”，面板于是把一次读库故障
// 画成“还没有会话”的空态。只有 ENOENT/ENOTDIR 才等于“宿主还没生成库”。
test('stat 失败的 errno 决定是“缺库”还是“读不到”', () => {
  assert.equal(classifyStatError('ENOENT'), 'missing');
  assert.equal(classifyStatError('ENOTDIR'), 'missing');
  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'ENFILE', 'EIO', '']) {
    assert.equal(classifyStatError(code), 'unreadable', `${code || '(空)'} 不能算作库缺失`);
  }

  const absent = probeDbPath(path.join(os.tmpdir(), 'codedaddy-never-created', 'workbuddy.db'));
  assert.equal(absent.state, 'missing');
  assert.equal(absent.errno, 'ENOENT', '缺库时必须带回 errno，日志才有据可查');
  assert.equal(dbPathState(path.join(os.tmpdir(), 'codedaddy-never-created', 'x.db')), 'missing');
});

test('translateDbError 保留 SESSION_DB_UNREADABLE 与原始错误码', (t) => {
  const root = tempRoot(t);
  const occupied = path.join(root, 'occupied.db');
  fs.mkdirSync(occupied);
  const error = new Error('unable to open database file');
  error.code = 'SQLITE_CANTOPEN';
  const translated = translateDbError(error, occupied, '查询');
  assert.equal(translated.code, SESSION_DB_UNREADABLE);
  assert.equal(translated.causeCode, 'SQLITE_CANTOPEN', '排障需要原始错误码');
  assert.equal(translated.errno, '', 'stat 成功时 errno 为空，文案回落到“被占用”');
  assert.match(translated.message, /占用/);
  assert.equal(translated.dbPath, occupied);

  // stat 本身失败（权限/句柄等）时必须把 errno 带回错误对象，日志才能定位。
  const realFs = fs.statSync;
  fs.statSync = () => { const failure = new Error('EACCES'); failure.code = 'EACCES'; throw failure; };
  try {
    const denied = translateDbError(new Error('unable to open database file'), occupied, '查询');
    assert.equal(denied.code, SESSION_DB_UNREADABLE);
    assert.equal(denied.errno, 'EACCES', '读不到时必须保留 stat 的 errno');
    assert.match(denied.message, /EACCES/);
  } finally {
    fs.statSync = realFs;
  }

  const missing = translateDbError(error, path.join(root, 'nope', 'workbuddy.db'), '查询');
  assert.equal(missing.code, SESSION_DB_MISSING);
});

test('宿主会话库不存在时分类为 SESSION_DB_MISSING，不暴露 sqlite 原始文案', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'not-created-yet', 'workbuddy.db');
  const db = createSessionDb({ dbPath });
  await assert.rejects(() => db.all('SELECT 1 AS value;'), (error) => {
    assert.equal(error.code, SESSION_DB_MISSING, '缺库必须单独标记，前端才能显示空态');
    assert.equal(error.dbPath, dbPath, '错误必须带上真实路径，便于用户反馈与排障');
    assert.match(error.message, /尚未生成/, '文案要说明库还没生成，而不是“加载失败”');
    assert.doesNotMatch(error.message, /unable to open database file|SQLITE_CANTOPEN/,
      '不能把 sqlite 原始英文错误透给用户');
    return true;
  });
});

test('路径被目录占用时分类为 SESSION_DB_UNREADABLE', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'occupied');
  fs.mkdirSync(dbPath);
  const db = createSessionDb({ dbPath });
  await assert.rejects(() => db.all('SELECT 1 AS value;'), (error) => {
    assert.equal(error.code, SESSION_DB_UNREADABLE);
    assert.match(error.message, /占用/);
    return true;
  });
});

test('写操作会自建库目录，新装用户也能建表并读回', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'nested', 'data', 'credit-usage.db');
  const db = createSessionDb({ dbPath });
  await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  await db.run('INSERT INTO t (value) VALUES (?);', ['ok']);
  const rows = await db.all('SELECT value FROM t;');
  assert.deepEqual(rows.map((row) => row.value), ['ok']);
  assert.ok(fs.existsSync(dbPath), 'run 必须真的创建库文件，而不是静默失败');
});

test('缺表等 SQL 错误保持原文案，不被误判成库缺失', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'schema.db');
  const db = createSessionDb({ dbPath });
  await db.run('CREATE TABLE present (id INTEGER);');
  await assert.rejects(() => db.all('SELECT * FROM missing;'), (error) => {
    assert.equal(error.code, undefined, '缺表不是打开失败，不能被分类成 SESSION_DB_MISSING');
    assert.match(error.message, /^sqlite 查询失败: /);
    assert.match(error.message, /no such table/);
    return true;
  });
});

test('只读查询遇到瞬时打不开会重试，但缺库立即失败', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'busy.db');
  fs.writeFileSync(dbPath, '');

  let opens = 0;
  const fakeSqlite = {
    DatabaseSync: class {
      constructor() {
        opens += 1;
        if (opens <= 2) throw new Error('unable to open database file');
      }
      exec() {}
      prepare() { return { all: () => [{ value: 7 }] }; }
      close() {}
    },
  };
  const db = createSessionDb({ dbPath, nodeSqlite: fakeSqlite, readRetryDelaysMs: [0, 0] });
  const rows = await db.all('SELECT 7 AS value;');
  assert.deepEqual(rows.map((row) => row.value), [7]);
  assert.equal(opens, 3, '前两次瞬时失败必须被重试吸收，第三次才成功');

  const noRetryPath = path.join(root, 'still-busy.db');
  fs.writeFileSync(noRetryPath, '');
  opens = 0;
  const immediate = {
    DatabaseSync: class {
      constructor() { opens += 1; throw new Error('unable to open database file'); }
    },
  };
  await assert.rejects(
    () => createSessionDb({ dbPath: noRetryPath, nodeSqlite: immediate, readRetryDelaysMs: [] }).all('SELECT 1;'),
    (error) => {
      assert.equal(error.code, SESSION_DB_UNREADABLE, '重试次数用尽后必须抛出可重试的读失败');
      assert.equal(opens, 1, '没有配置重试时不允许偷偷多开连接');
      return true;
    },
  );
});

test('database is locked / 库损坏按不可读处理，前者重试、后者不重试', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'locked.db');
  fs.writeFileSync(dbPath, '');
  let opens = 0;
  const lockedThenOk = {
    DatabaseSync: class {
      constructor() { opens += 1; }
      exec() {}
      prepare() {
        // busy_timeout 用尽后 SQLite 抛出的真实文案；此前会落到通用 500 分支。
        if (opens <= 2) throw new Error('database is locked');
        return { all: () => [{ value: 1 }] };
      }
      close() {}
    },
  };
  const rows = await createSessionDb({ dbPath, nodeSqlite: lockedThenOk, readRetryDelaysMs: [0, 0] }).all('SELECT 1;');
  assert.deepEqual(rows.map((row) => row.value), [1], '锁等待失败必须被重试吸收');
  assert.equal(opens, 3);

  let attempts = 0;
  const alwaysLocked = {
    DatabaseSync: class {
      constructor() { attempts += 1; }
      exec() {}
      prepare() { throw new Error('database is locked'); }
      close() {}
    },
  };
  await assert.rejects(
    () => createSessionDb({ dbPath, nodeSqlite: alwaysLocked, readRetryDelaysMs: [0] }).all('SELECT 1;'),
    (error) => {
      assert.equal(error.code, SESSION_DB_UNREADABLE, '用尽重试后必须走 503 语义而不是 500');
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.equal(attempts, 2);

  const corrupt = translateDbError(new Error('file is not a database'), dbPath, '查询');
  assert.equal(corrupt.code, SESSION_DB_UNREADABLE, '损坏的库不能被当成“没有会话”');
  assert.equal(corrupt.retryable, false, '损坏是确定性状态，重试没有意义');
});

test('daemon 在缺库时给会话页返回空态，并把错误翻译成可读文案', () => {
  const root = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  const requireLine = /const \{ createSessionDb, normalizeSessionIdBatch, parameterCount, SESSION_DB_MISSING, SESSION_DB_UNREADABLE \} = require\('\.\/session-db\.js'\)/;
  assert.match(daemon, requireLine, 'daemon 必须引用统一的缺库 / 读不到标记，不能自己拼字符串');

  // 会话列表：缺库是空态（200），不是 500；必须带可操作提示与真实路径。
  assert.match(daemon, /if \(e && e\.code === SESSION_DB_MISSING\) \{[\s\S]{0,600}sessionDbMissing: true,[\s\S]{0,300}sessionDbPath: e\.dbPath \|\| ''/,
    '会话列表在缺库时必须返回 200 + sessionDbMissing + 路径');
  assert.match(daemon, /sessionDbMissing: true,[\s\S]{0,400}hint: '[^']*会话数据库[^']*'/,
    '空态必须给出“客户端生成后刷新”的指引');

  // 库存在但读不到：必须是可重试的错误（503），不能伪装成“没有会话”的空态。
  assert.match(daemon, /if \(e && e\.code === SESSION_DB_UNREADABLE\) \{[\s\S]{0,500}json\(res, 503, \{[\s\S]{0,300}sessionDbUnreadable: true/,
    '读不到时必须返回 503 + sessionDbUnreadable，前端才能区分故障与空态');
  assert.match(daemon, /会话数据库暂时无法读取 errno=/, '读不到时必须把 errno 写进日志');

  // 工作区筛选同样不能把 500 抛给面板。
  assert.match(daemon, /p === '\/api\/sessions\/workspaces'[\s\S]{0,600}SESSION_DB_MISSING[\s\S]{0,200}workspaces: \[\]/,
    '工作区筛选在缺库时应返回空数组');
  assert.match(daemon, /p === '\/api\/sessions\/workspaces'[\s\S]{0,900}SESSION_DB_UNREADABLE[\s\S]{0,300}503/,
    '工作区筛选在读不到时也要给出可重试状态');
});

test('inject 的会话页把缺库渲染成空态而不是加载失败', () => {
  const root = path.join(__dirname, '..');
  const inject = fs.readFileSync(path.join(root, 'inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  assert.match(inject, /if \(d && d\.sessionDbMissing\) \{[\s\S]{0,700}listEl\.innerHTML = '<div class="wbs-empty">'/,
    '前端必须识别 sessionDbMissing 并渲染空态说明');
  assert.match(inject, /esc\(d\.hint \|\|[^)]*\)/, '空态必须使用 daemon 返回的指引文案');

  // 空态文案让用户“点上方刷新”，工具栏就必须真的有一个刷新按钮。
  assert.match(inject, /id="wbs-sess-refresh"[^>]*title="重新读取会话列表"/,
    '会话工具栏必须有刷新按钮，否则空态提示指向一个不存在的控件');
  assert.match(inject, /#wbs-sess-purge,#wbs-sess-refresh,#wbs-sess-search/,
    '批量模式下刷新按钮必须一并禁用');

  // 读不到时保留旧列表并给出重试入口，不能清空成“没有会话”。
  assert.match(inject, /var unreadable = failure\.sessionDbUnreadable === true;/,
    '前端必须区分“读不到”与“没会话”');
  assert.match(inject, /if \(unreadable && \(sessionsState\.list \|\| \[\]\)\.length\) \{[\s\S]{0,400}renderSessions\(\);[\s\S]{0,400}return;/,
    '已有列表时读失败必须保留上次结果，并重新渲染旧列表');
  assert.match(inject, /id="wbs-sess-retry"/, '没有旧列表时必须给重试按钮');
});

// WorkBuddy 数据目录可能被用户迁移（.workbuddy 是指向其他盘的通道），也可能
// 升级后宿主把 workbuddy.db 放到其它候选位置。配置路径没有库时 daemon 必须探测，
// 而不是直接告诉用户「还没有会话」；缺库空态也不能把自动同步偏好重置为关闭。
test('会话库缺失时探测迁移后的数据目录，并保留自动同步偏好', () => {
  const root = path.join(__dirname, '..');
  const daemonSource = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  assert.match(daemonSource, /function detectWorkBuddyDataRoot\(profile\)/,
    '必须声明数据目录探测函数');
  assert.match(daemonSource, /PROFILE\.sessionDb = path\.join\(DETECTED_WORKBUDDY_ROOT, 'workbuddy\.db'\)/,
    '探测到数据目录后必须同步会话库路径');
  const detectBlock = daemonSource.slice(
    daemonSource.indexOf('function detectWorkBuddyDataRoot'),
    daemonSource.indexOf('const DETECTED_WORKBUDDY_ROOT')
  );
  assert.doesNotMatch(detectBlock, /path\.join\(home, '\.workbuddy-ai'\)|APPDATA/,
    'CN/AI 是两个产品，不能互相探测对方的数据目录，也不能靠全局 AppData 猜测');
  assert.match(detectBlock, /'backup'/, '迁移留下的备份库不能被当成有效会话库');
  assert.ok(
    daemonSource.indexOf('const DETECTED_WORKBUDDY_ROOT') < daemonSource.indexOf('const SESSION_SEARCH'),
    '路径探测必须发生在会话检索组件创建之前'
  );

  const missingStart = daemonSource.indexOf("if (e && e.code === SESSION_DB_MISSING)");
  assert.ok(missingStart >= 0, '会话列表必须保留缺库分支');
  const missingEnd = daemonSource.indexOf('const unavailable = /', missingStart);
  const missingBlock = daemonSource.slice(missingStart, missingEnd > missingStart ? missingEnd : missingStart + 2000);
  assert.match(missingBlock, /autoCopyAll, ownership: null/, '缺库空态必须回传已保存的自动同步偏好');
  assert.doesNotMatch(missingBlock, /autoCopyAll: false/,
    '不能因为库暂时缺失就把「同步所有会话」强制改成关闭');

  const inject = fs.readFileSync(path.join(root, 'inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(inject, /sessionsState\.autoCopyAll = !!\(d && d\.autoCopyAll\);/,
    '前端缺库空态必须沿用 daemon 回传的偏好，而不是写死 false');
});
