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
  createSessionDb,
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

test('daemon 在缺库时给会话页返回空态，并把错误翻译成可读文案', () => {
  const root = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  const requireLine = /const \{ createSessionDb, normalizeSessionIdBatch, parameterCount, SESSION_DB_MISSING \} = require\('\.\/session-db\.js'\)/;
  assert.match(daemon, requireLine, 'daemon 必须引用统一的缺库标记，不能自己拼字符串');

  // 会话列表：缺库是空态（200），不是 500；必须带可操作提示与真实路径。
  assert.match(daemon, /if \(e && e\.code === SESSION_DB_MISSING\) \{[\s\S]{0,600}sessionDbMissing: true,[\s\S]{0,300}sessionDbPath: e\.dbPath \|\| ''/,
    '会话列表在缺库时必须返回 200 + sessionDbMissing + 路径');
  assert.match(daemon, /sessionDbMissing: true,[\s\S]{0,400}hint: '[^']*会话数据库[^']*'/,
    '空态必须给出“客户端生成后刷新”的指引');

  // 工作区筛选同样不能把 500 抛给面板。
  assert.match(daemon, /p === '\/api\/sessions\/workspaces'[\s\S]{0,600}SESSION_DB_MISSING[\s\S]{0,200}workspaces: \[\]/,
    '工作区筛选在缺库时应返回空数组');
});

test('inject 的会话页把缺库渲染成空态而不是加载失败', () => {
  const root = path.join(__dirname, '..');
  const inject = fs.readFileSync(path.join(root, 'inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  assert.match(inject, /if \(d && d\.sessionDbMissing\) \{[\s\S]{0,700}listEl\.innerHTML = '<div class="wbs-empty">'/,
    '前端必须识别 sessionDbMissing 并渲染空态说明');
  assert.match(inject, /esc\(d\.hint \|\|[^)]*\)/, '空态必须使用 daemon 返回的指引文案');
});
