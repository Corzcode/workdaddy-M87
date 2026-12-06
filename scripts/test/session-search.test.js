'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSessionSearch } = require('../session-search.js');

function messageLine(text, role = 'user') {
  return JSON.stringify({ type: 'message', message: { role, content: [{ type: 'text', text }] } });
}

function writeTranscript(root, project, sessionId, lines) {
  const dir = path.join(root, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sessionId + '.jsonl'), lines.join('\n') + '\n', 'utf8');
}

let tmpRoot;
let search;
let sessions;

function phraseQuery() {
  return search.status().ftsEnabled ? '独特词' : '中';
}

test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-session-search-'));
  const now = Date.now();
  sessions = [
    {
      id: 'sess-1',
      user_id: 'u1',
      title: '中文标题 Alpha',
      custom_title: null,
      cwd: 'E:\\ws\\alpha',
      updated_at: now - 10000,
      last_activity_at: now - 10000,
    },
    {
      id: 'sess-2',
      user_id: 'u2',
      title: 'Beta session',
      custom_title: 'Beta 自定义',
      cwd: '/ws/beta',
      updated_at: now - 200000,
      last_activity_at: now - 200000,
    },
  ];
  writeTranscript(tmpRoot, 'project-alpha', 'sess-1', [
    messageLine('这是中文测试内容，包含独特词汇用于检索'),
    JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '回答正文也应当被索引' },
          { type: 'tool_use', name: 'read', input: { path: 'x'.repeat(5000) } },
        ],
      },
    }),
  ]);
  writeTranscript(tmpRoot, 'project-beta', 'sess-2', [
    messageLine('hello world only for beta'),
  ]);

  search = createSessionSearch({
    dbPath: path.join(tmpRoot, 'index', 'session-search.db'),
    dataRoot: tmpRoot,
    listSessions: () => sessions,
  });
  await search.initialize();
  // Start from a clean index state.
  search.removeSession('sess-1');
  search.removeSession('sess-2');
  await search.indexSessionNow('sess-1', { force: true });
  await search.indexSessionNow('sess-2', { force: true });
});

test.after(() => {
  if (search) search.close();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('中文 3 字符经 FTS 命中正文', (t) => {
  if (!search.status().ftsEnabled) return t.skip('当前 SQLite 不支持 FTS5 trigram');
  const result = search.search({ q: '独特词' });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'fts');
  assert.equal(result.total, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].sessionId, 'sess-1');
  assert.ok(result.results[0].snippet.length > 0);
});

test('1 字符查询回退 LIKE 并匹配标题', () => {
  const result = search.search({ q: '中' });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'simple');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].sessionId, 'sess-1');
});

test('account 与 cwd 过滤生效', () => {
  const byAccount = search.search({ q: phraseQuery(), account: 'u2' });
  assert.equal(byAccount.results.length, 0);

  const byWorkspace = search.search({ q: phraseQuery(), workspace: '/ws/beta' });
  assert.equal(byWorkspace.results.length, 0);

  const matching = search.search({ q: phraseQuery(), account: 'u1', workspace: 'E:\\ws\\alpha' });
  assert.equal(matching.results.length, 1);
  assert.equal(matching.results[0].uid, 'u1');

  const oneCharFiltered = search.search({ q: '中', account: 'u2' });
  assert.equal(oneCharFiltered.results.length, 0);
});

test('重复索引同一会话不产生重复结果', async () => {
  await search.indexSessionNow('sess-1', { force: true });
  await search.indexSessionNow('sess-1', { force: true });
  const result = search.search({ q: phraseQuery() });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].sessionId, 'sess-1');
});

test('start 后台全量索引后状态为 ready', async () => {
  const instance = createSessionSearch({
    dbPath: path.join(tmpRoot, 'index', 'start-index.db'),
    dataRoot: tmpRoot,
    listSessions: () => sessions,
  });
  try {
    await instance.initialize();
    const result = await instance.start();
    assert.equal(result.state, 'ready');
    assert.equal(result.indexed, 2);
    const found = instance.search({ q: '中' });
    assert.equal(found.results.length, 1);
    assert.equal(found.state, 'ready');
  } finally {
    instance.close();
  }
});

test('start 后立即搜索返回 building 状态', async () => {
  const instance = createSessionSearch({
    dbPath: path.join(tmpRoot, 'index', 'building-index.db'),
    dataRoot: tmpRoot,
    listSessions: () => sessions,
  });
  try {
    const pending = instance.start();
    const immediate = instance.search({ q: '中' });
    assert.equal(immediate.ok, true);
    assert.equal(immediate.state, 'building');
    const finished = await pending;
    assert.equal(finished.state, 'ready');
    assert.equal(instance.status().state, 'ready');
  } finally {
    instance.close();
  }
});

test('增量索引先打开数据库后仍会执行全量扫描', async () => {
  const instance = createSessionSearch({
    dbPath: path.join(tmpRoot, 'index', 'started-index.db'),
    dataRoot: tmpRoot,
    listSessions: () => sessions,
  });
  try {
    await instance.initialize();
    await instance.indexSessionNow('sess-2', { force: true });
    assert.equal(instance.status().started, false);
    assert.equal(instance.search({ q: 'Alpha' }).results.length, 0);
    const result = await instance.start();
    assert.equal(instance.status().started, true);
    assert.equal(result.state, 'ready');
    assert.equal(instance.search({ q: 'Alpha' }).results.length, 1);
  } finally {
    instance.close();
  }
});

test('node:sqlite 不可用时降级且检索不抛错', async () => {
  const instance = createSessionSearch({
    dbPath: path.join(tmpRoot, 'index', 'degraded.db'),
    dataRoot: tmpRoot,
    listSessions: () => sessions,
    nodeSqlite: null,
  });
  try {
    const initialized = await instance.initialize();
    assert.equal(initialized.state, 'degraded');
    assert.equal(instance.status().ftsEnabled, false);
    const result = instance.search({ q: '中' });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'degraded');
    assert.deepEqual(result.results, []);
    assert.equal((await instance.start()).state, 'degraded');
  } finally {
    instance.close();
  }
});

test('会话文件修改后增量更新索引', async () => {
  sessions[0].title = '增量更新 Alpha';
  writeTranscript(tmpRoot, 'project-alpha', 'sess-1', [
    messageLine('增量更新后的独特短语，用于确认重建生效'),
  ]);
  const file = path.join(tmpRoot, 'projects', 'project-alpha', 'sess-1.jsonl');
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(file, future, future);
  const result = await search.indexSessionNow('sess-1');
  assert.equal(result.indexed, true);
  const found = search.search({ q: search.status().ftsEnabled ? '独特短语' : '增量更新' });
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].sessionId, 'sess-1');
  assert.ok(found.sessions >= 2);
});

test('仅标题变化时增量更新索引', async () => {
  sessions[1].custom_title = 'Beta 重命名标题';
  const result = await search.indexSessionNow('sess-2');
  assert.equal(result.indexed, true);
  const found = search.search({ q: '重命名标题' });
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].sessionId, 'sess-2');
});

test('列表返回新对象时标题变化也能增量更新索引', async () => {
  // 真实 daemon 每次 listSessions 都返回新对象；旧实现会命中 sessionCache
  // 里的旧对象，导致标题/账号变化被忽略。
  sessions[1] = { ...sessions[1], custom_title: 'Beta 新对象标题' };
  const result = await search.indexSessionNow('sess-2');
  assert.equal(result.indexed, true);
  const found = search.search({ q: '新对象标题' });
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].sessionId, 'sess-2');
});

test('索引库达到软上限后只索引标题', async () => {
  const instance = createSessionSearch({
    dbPath: path.join(tmpRoot, 'index', 'limited-index.db'),
    dataRoot: tmpRoot,
    listSessions: () => sessions,
    dbMaxBytes: 1,
  });
  try {
    await instance.initialize();
    await instance.indexSessionNow('sess-2', { force: true });
    assert.equal(instance.status().indexed, 1);
    const byTitle = instance.search({ q: 'Beta' });
    assert.ok(byTitle.results.length >= 1);
    assert.equal(byTitle.results[0].sessionId, 'sess-2');
    const byBody = instance.search({ q: 'hello' });
    assert.equal(byBody.results.length, 0);
  } finally {
    instance.close();
  }
});

// 删除测试放在最后：删除会写入墓碑，后续测试不应再依赖 sess-1。
test('removeSession 后不再命中', () => {
  assert.equal(search.removeSession('sess-1'), true);
  const ftsResult = search.search({ q: '独特词' });
  assert.equal(ftsResult.results.length, 0);
  const likeResult = search.search({ q: '中' });
  assert.equal(likeResult.results.length, 0);
  assert.equal(search.status().indexed, 1);
});

test('删除后迟到的增量索引不会把会话重新写回', async () => {
  const result = await search.indexSessionNow('sess-1');
  assert.equal(result.indexed, false);
  assert.equal(result.reason, 'removed');
  assert.equal(search.search({ q: '独特词' }).results.length, 0);
  assert.equal(search.search({ q: '中' }).results.length, 0);
});

// reindex 测试使用独立实例和独立索引库，避免复用上面的删除墓碑状态。
test('reindex 校正：索引新增、同步改名、清理移除并可恢复', async () => {
  const reindexRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-session-reindex-'));
  const now = Date.now();
  let list = [];
  let listDelayMs = 0;
  const instance = createSessionSearch({
    dbPath: path.join(reindexRoot, 'index', 'reindex.db'),
    dataRoot: reindexRoot,
    listSessions: async () => {
      if (listDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, listDelayMs));
      return list;
    },
  });
  writeTranscript(reindexRoot, 'project-one', 'rid-1', [messageLine('重建索引的独特正文')]);
  writeTranscript(reindexRoot, 'project-two', 'rid-2', [messageLine('第二个会话的独特正文')]);
  try {
    // 先完成一次 start，确保后续 reindex 只处理新增会话。
    await instance.start();

    list = [
      {
        id: 'rid-1', user_id: 'u1', title: '重建标题一', custom_title: null,
        cwd: 'E:\\ws\\one', updated_at: now, last_activity_at: now,
      },
      {
        id: 'rid-2', user_id: 'u2', title: '重建标题二', custom_title: null,
        cwd: '/ws/two', updated_at: now - 1000, last_activity_at: now - 1000,
      },
    ];
    const added = await instance.reindex();
    assert.equal(added.ok, true);
    assert.equal(added.state, 'ready');
    assert.equal(added.indexed, 2);
    assert.equal(added.removed, 0);
    assert.equal(added.total, 2);
    assert.equal(instance.status().indexed, 2);

    // 改名：listSessions 每次返回新对象，reindex 仍应更新标题。
    list = list.map((item) => item.id === 'rid-1'
      ? { ...item, custom_title: '重建后新标题' }
      : item);
    const renamed = await instance.reindex();
    assert.equal(renamed.ok, true);
    assert.equal(renamed.indexed, 1);
    const renamedHit = instance.search({ q: '重建后新标题' });
    assert.equal(renamedHit.results.length, 1);
    assert.equal(renamedHit.results[0].sessionId, 'rid-1');

    // reindex 进行期间仍可搜索已有文档。
    listDelayMs = 60;
    const pending = instance.reindex();
    await new Promise((resolve) => setImmediate(resolve));
    const during = instance.search({ q: '重建后新标题' });
    assert.equal(during.state, 'building');
    assert.equal(during.results.length, 1);
    await pending;
    listDelayMs = 0;
    assert.equal(instance.status().state, 'ready');

    // 从会话列表移除后，reindex 删除对应旧文档。
    list = list.filter((item) => item.id !== 'rid-2');
    const pruned = await instance.reindex();
    assert.equal(pruned.removed, 1);
    assert.equal(pruned.total, 1);
    assert.equal(instance.search({ q: '重建标题二' }).results.length, 0);

    // 连续两次校正：第二次没有新增也没有删除。
    await instance.reindex();
    const steady = await instance.reindex();
    assert.equal(steady.indexed, 0);
    assert.equal(steady.removed, 0);

    // 重新出现在列表中的会话可清除删除墓碑并恢复索引。
    list = list.concat([{
      id: 'rid-2', user_id: 'u2', title: '恢复标题二', custom_title: null,
      cwd: '/ws/two', updated_at: now, last_activity_at: now,
    }]);
    const restored = await instance.reindex();
    assert.equal(restored.indexed, 1);
    assert.equal(instance.search({ q: '恢复标题二' }).results.length, 1);
  } finally {
    instance.close();
    fs.rmSync(reindexRoot, { recursive: true, force: true });
  }
});

test('reindex 读取会话列表失败时保留已有索引', async () => {
  const failureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-session-reindex-failure-'));
  const now = Date.now();
  let failList = false;
  const list = [{
    id: 'keep-1', user_id: 'u1', title: '保留索引标题', custom_title: null,
    cwd: '/ws/keep', updated_at: now, last_activity_at: now,
  }];
  writeTranscript(failureRoot, 'project-keep', 'keep-1', [messageLine('保留索引正文')]);
  const instance = createSessionSearch({
    dbPath: path.join(failureRoot, 'index', 'failure.db'),
    dataRoot: failureRoot,
    listSessions: () => {
      if (failList) throw new Error('db busy');
      return list;
    },
  });
  try {
    await instance.start();
    assert.equal(instance.search({ q: '保留' }).results.length, 1);
    failList = true;
    const result = await instance.reindex();
    assert.equal(result.ok, false);
    assert.equal(result.removed, 0);
    assert.equal(instance.search({ q: '保留' }).results.length, 1);
    assert.equal(instance.status().state, 'ready');
  } finally {
    instance.close();
    fs.rmSync(failureRoot, { recursive: true, force: true });
  }
});

test('并发 reindex 复用同一个任务', async () => {
  const concurrentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-session-reindex-concurrent-'));
  let releaseList;
  const gate = new Promise((resolve) => { releaseList = resolve; });
  const instance = createSessionSearch({
    dbPath: path.join(concurrentRoot, 'index', 'concurrent.db'),
    dataRoot: concurrentRoot,
    listSessions: () => gate.then(() => []),
  });
  try {
    const first = instance.reindex();
    const second = instance.reindex();
    assert.equal(first, second);
    releaseList();
    const result = await first;
    assert.equal(result.ok, true);
    assert.equal(result.total, 0);
  } finally {
    instance.close();
    fs.rmSync(concurrentRoot, { recursive: true, force: true });
  }
});
