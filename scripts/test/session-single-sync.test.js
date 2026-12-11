'use strict';

// ISSUE #42：会话列表里选中单个账号下的单条任务后，同步按钮点不动。
// 根因是共享会话池开启时前端把单条同步入口整个隐藏（行内图标不渲染、
// 批量「同步」按钮不显示），用户看到的是按钮消失或点不动。这里锁定新契约：
//   1. 共享池开启时仍渲染行内同步按钮与批量同步按钮；
//   2. 点击后先说明原因，确认关闭共享池再继续同步；
//   3. 共享池关闭时保持原有的单条复制流程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectPath = path.join(__dirname, '..', 'inject.js');
const injectSource = fs.readFileSync(injectPath, 'utf8').replace(/\r\n/g, '\n');

function sliceSource(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ===== 1. 渲染层：共享池开启也保留单条同步入口 =====
function renderSessionsInSandbox(sessions, stateExtra) {
  const code = sliceSource(
    '    function isTaskSessionRecordUI(s) {',
    '    function updateAutoCopyAllButton() {',
    'renderSessions'
  );
  const listEl = { innerHTML: '', querySelector: function () { return null; } };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: [], selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0,
    sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const sandbox = {
    sessionsState: state,
    esc: escapeHtml,
    escAttr: escapeHtml,
    fmtHumanTime: function () { return '刚刚'; },
    sessionCopySizeText: function () { return '1 KB'; },
    sessionCopyCountText: function (n) { return String(n); },
    shortWs: function (w) { const parts = String(w || '').split(/[\\/]/); return parts[parts.length - 1] || ''; },
    updateAutoCopyAllButton: function () {},
    updateAutomationSyncButton: function () {},
    updateSharedPoolButton: function () {},
    updateSessionSummary: function () {},
    bindSessEvents: function () {},
    sessionsPane: {
      querySelector: function (selector) {
        if (selector === '#wbs-sess-list') return listEl;
        if (selector === '#wbs-sess-count') return countEl;
        return null;
      },
    },
    root: {},
    toast: function () {},
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

const normalSession = {
  id: 'sess-1', user_id: 'uid-a', title: '普通会话', cwd: 'E:\\WorkDaddy',
  spaceId: 'space-1', spaceName: 'WorkDaddy', spaceOrder: 1, totalBytes: 10, last_activity_at: 1,
};
const taskSession = {
  id: 'task-1', user_id: 'uid-a', title: '单一任务', cwd: '', is_playground: 1,
  totalBytes: 0, last_activity_at: 1,
};

test('共享会话池开启时普通会话与任务行仍渲染可点击的同步按钮', () => {
  const { html, state } = renderSessionsInSandbox(
    [normalSession, taskSession],
    { sharedPool: { enabled: true } }
  );
  assert.equal(state.sharedPool.enabled, true);
  const syncTags = html.match(/<button class="wbs-sess-sync"[^>]*>/g) || [];
  assert.equal(syncTags.length, 2, '普通会话与任务行都必须有同步按钮');
  for (const tag of syncTags) {
    assert.doesNotMatch(tag, /disabled/, '同步按钮不能被禁用');
    assert.match(tag, /title="同步到其他账号"/);
  }
  // 共享池开启时自动同步开关仍由服务端语义停用，不要顺手把它放出来。
  assert.equal((html.match(/class="wbs-sess-auto"/g) || []).length, 0);
});

// ===== 2. 批量同步按钮：已选 1 条即可见 =====
function makeEl(extra) {
  const el = {
    style: {}, textContent: '', innerHTML: '', disabled: false, onclick: null,
    classList: {
      _set: new Set(),
      add: function (c) { this._set.add(c); },
      remove: function (c) { this._set.delete(c); },
      contains: function (c) { return this._set.has(c); },
      toggle: function () {},
    },
    querySelector: function () { return null; },
  };
  return Object.assign(el, extra || {});
}

function updateSessCountInSandbox(options) {
  const code = sliceSource('    function updateSessCount() {', '    // 全选按钮', 'updateSessCount');
  const state = {
    uid: 'uid-a',
    list: options.list,
    selected: options.selected,
    totalBytes: 0,
    batchMode: true,
    minBytes: 0,
    autoCopyAll: false,
    sharedPool: options.sharedPool,
  };
  const els = {
    '#wbs-sess-count': makeEl(),
    '#wbs-sess-batch-count': makeEl(),
    '#wbs-sess-copy': makeEl(),
    '#wbs-sess-export': makeEl(),
    '#wbs-sess-delete': makeEl(),
    '#wbs-sess-batch': makeEl(),
  };
  const sandbox = {
    sessionsState: state,
    filteredSessions: function () {
      return state.list.filter(function (s) { return Number(s.totalBytes) >= state.minBytes; });
    },
    isSharedPoolEnabledUI: function () { return !!state.sharedPool && !!state.sharedPool.enabled; },
    updateSessionSummary: function () {},
    syncCheckAllBtn: function () {},
    sessionsPane: { querySelector: function (sel) { return els[sel] || null; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nupdateSessCount();', sandbox, { filename: 'inject-updateSessCount.js' });
  return els;
}

test('共享会话池开启时选中单条任务仍显示批量同步按钮', () => {
  const withSelection = updateSessCountInSandbox({
    list: [normalSession, taskSession],
    selected: { 'task-1': true },
    sharedPool: { enabled: true },
  });
  assert.equal(withSelection['#wbs-sess-copy'].style.display, '', '已选 1 条时同步按钮必须可见');
  assert.equal(withSelection['#wbs-sess-batch-count'].textContent, '已选 1');

  const withoutSelection = updateSessCountInSandbox({
    list: [normalSession, taskSession],
    selected: {},
    sharedPool: { enabled: true },
  });
  assert.equal(withoutSelection['#wbs-sess-copy'].style.display, 'none', '未选中时仍隐藏');
});

// ===== 3/4. 弹窗流程：共享池先说明再继续，池关闭时直接同步 =====
function makeModalSandbox(options) {
  const code = sliceSource('    function openPoolSyncGate(ids) {', '    function openPurgeDeletedModal() {', 'openCopyModal');
  const titleEl = makeEl();
  const bodyEl = makeEl();
  const okBtn = makeEl();
  const targetSelect = { value: '' };
  Object.defineProperty(bodyEl, 'innerHTML', {
    get: function () { return this._html || ''; },
    set: function (value) {
      this._html = value;
      this._hasTarget = /id="wbs-sess-target"/.test(String(value));
    },
  });
  bodyEl.querySelector = function (sel) {
    if (sel === '#wbs-sess-target' && bodyEl._hasTarget) return targetSelect;
    return null;
  };
  const pane = {
    __wbsCopyReqSerial: 0,
    querySelector: function (sel) {
      if (sel === '#wbs-sess-modal-title') return titleEl;
      if (sel === '#wbs-sess-modal-body') return bodyEl;
      if (sel === '#wbs-sess-modal-ok') return okBtn;
      return null;
    },
  };
  const state = {
    list: [normalSession, taskSession],
    selected: { 'task-1': true },
    sharedPool: { enabled: !!options.sharedPoolEnabled },
    accounts: [],
    uid: 'uid-a',
  };
  const record = { api: [], toast: [], modal: [], render: 0, count: 0, poolBtn: 0, load: 0 };
  const sandbox = {
    sessionsState: state,
    sessionsPane: pane,
    root: {},
    document: { title: '' },
    WBS_LANGUAGE: 'zh-CN',
    wbsTranslateString: function (value) { return value; },
    tr: function (s) { return s; },
    esc: escapeHtml,
    escAttr: escapeHtml,
    isSharedPoolEnabledUI: function () { return !!state.sharedPool && !!state.sharedPool.enabled; },
    showSessModal: function (show) {
      record.modal.push(!!show);
      if (!show) pane.__wbsCopyReqSerial += 1;
    },
    toast: function (msg, danger) { record.toast.push({ msg: String(msg), danger: !!danger }); },
    api: function (url, opts) {
      record.api.push({ url: url, opts: opts || null });
      if (url === '/api/sessions/shared-pool') {
        return Promise.resolve({ ok: true, sharedPool: { enabled: false } });
      }
      if (url === '/api/accounts') {
        return Promise.resolve({
          ok: true,
          accounts: [
            { uid: 'uid-a', nickname: '账号 A' },
            { uid: 'uid-b', nickname: '账号 B' },
          ],
          current: { uid: 'uid-a' },
        });
      }
      if (url === '/api/sessions/copy') {
        return Promise.resolve({ ok: true, copied: 1, skipped: 0, conflicts: 0 });
      }
      return Promise.reject(new Error('unexpected ' + url));
    },
    updateSharedPoolButton: function () { record.poolBtn += 1; },
    renderSessions: function () { record.render += 1; },
    updateSessCount: function () { record.count += 1; },
    loadSessions: function () { record.load += 1; },
    sessionCopySummaryText: function () { return '同步完成'; },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'inject-openCopyModal.js' });
  return { sandbox, state, els: { titleEl, bodyEl, okBtn, targetSelect }, record };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('共享池开启时点击同步先说明原因并给出关闭后继续入口', async () => {
  const { sandbox, state, els, record } = makeModalSandbox({ sharedPoolEnabled: true });
  vm.runInContext("openCopyModal(['task-1']);", sandbox);

  assert.equal(els.titleEl.textContent, '同步前需要关闭共享会话池');
  assert.match(els.bodyEl.innerHTML, /共享会话池开启时所有账号共用同一份会话/);
  assert.equal(els.okBtn.textContent, '关闭并继续');
  assert.equal(els.okBtn.disabled, false, '继续按钮必须可点击');
  assert.equal(record.api.length, 0, '打开说明前不能请求账号列表');
  assert.equal(record.toast.length, 0, '不能再只弹一句无需复制');
  assert.deepEqual(record.modal, [true]);

  assert.equal(typeof els.okBtn.onclick, 'function');
  els.okBtn.onclick();
  await flush();
  await flush();

  const poolCall = record.api.find(function (item) { return item.url === '/api/sessions/shared-pool'; });
  assert.ok(poolCall, '必须请求关闭共享会话池');
  assert.equal(poolCall.opts.method, 'POST');
  assert.deepEqual(JSON.parse(poolCall.opts.body), { enabled: false });
  assert.equal(state.sharedPool.enabled, false, '关闭成功后要同步本地状态');
  assert.equal(record.poolBtn, 1, '共享池按钮状态要刷新');
  assert.ok(record.render >= 1, '列表要按新状态重绘');
  assert.ok(record.count >= 1);
  assert.ok(record.toast.some(function (t) { return /共享会话池已关闭，可以继续同步/.test(t.msg); }));

  const accountsCall = record.api.find(function (item) { return item.url === '/api/accounts'; });
  assert.ok(accountsCall, '关闭共享池后要继续进入目标账号弹窗');
  assert.match(els.bodyEl.innerHTML, /id="wbs-sess-target"/);
  assert.equal(els.okBtn.disabled, false, '目标账号加载完成后确定按钮可点击');
});

test('共享池关闭时单条同步直接进入目标账号弹窗并提交复制', async () => {
  const { sandbox, els, record } = makeModalSandbox({ sharedPoolEnabled: false });
  vm.runInContext("openCopyModal(['task-1']);", sandbox);

  assert.equal(els.okBtn.disabled, true, '账号列表加载完成前确定按钮保持禁用');
  assert.equal(record.api.length, 1);
  await flush();
  await flush();

  assert.match(els.bodyEl.innerHTML, /id="wbs-sess-target"/);
  assert.equal(els.okBtn.disabled, false);
  els.targetSelect.value = 'uid-b';
  els.okBtn.onclick();
  await flush();
  await flush();

  const copyCall = record.api.find(function (item) { return item.url === '/api/sessions/copy'; });
  assert.ok(copyCall, '必须提交单条复制请求');
  assert.deepEqual(JSON.parse(copyCall.opts.body), { ids: ['task-1'], targetUid: 'uid-b' });
  assert.ok(record.toast.some(function (t) { return /同步完成/.test(t.msg); }));
});

// ===== 5. 新增界面文案必须有英文译文 =====
test('共享池同步说明文案具备英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const en = (value) => sandbox.wbsTranslateString(value, 'en');
  const keys = [
    '同步前需要关闭共享会话池',
    '共享会话池开启时所有账号共用同一份会话，切换账号只转移归属，单条同步无法指定目标账号。关闭共享会话池不会删除或改动会话数据，各账号将恢复独立的会话列表。',
    '关闭并继续',
    '共享会话池已关闭，可以继续同步',
  ];
  for (const key of keys) {
    const translated = en(key);
    assert.notEqual(translated, key, `${key} 缺少英文译文`);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `${key} 的英文译文不能残留中文`);
  }
});
