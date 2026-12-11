'use strict';

// CodeDaddy（Agents 页面）自动化适配：新建入口、输入区、发送按钮与回执探测。
// WorkBuddy 的 cr-model-selector / conversation controller / wb-home-composer 在
// CodeDaddy 不存在，这里把按真实 DOM 结构实现的适配锁住，避免退回单一选择器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { probeCodeBuddySessionReceipt, receiptState } = require('../automation-runtime.js');
const compat = require('../workbuddy-compat.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return daemonSource.slice(start, end);
}

function surfaceExpression(focusComposer = false) {
  const source = extract('function automationCodeBuddySurfaceExpression', 'async function readAutomationAgentSurface');
  const factory = new Function(source + '\nreturn automationCodeBuddySurfaceExpression;')();
  return factory(focusComposer);
}

function visibleRect() {
  return { width: 300, height: 40, top: 500, left: 10, bottom: 540, right: 310 };
}

function node(attrs, options = {}) {
  const attributes = { ...attrs };
  return Object.assign({
    className: options.className || '',
    innerText: options.text || '',
    textContent: options.text || '',
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name); },
    getBoundingClientRect() { return options.rect || visibleRect(); },
    focus() { this.focused = true; },
    closest() { return null; },
  }, options.extra || {});
}

function queryMap(map) {
  return {
    querySelector(selector) { return (map[selector] || [])[0] || null; },
    querySelectorAll(selector) { return map[selector] || []; },
  };
}

function composer(text, placeholder) {
  const element = node({ 'data-slate-editor': 'true' }, { className: '_editable_3i84c_1', rect: visibleRect() });
  element.tagName = 'DIV';
  element.innerText = text + (placeholder || '');
  element.cloneNode = function cloneNode() {
    let current = element.innerText;
    return {
      textContent: '',
      querySelectorAll(selector) {
        if (!placeholder || selector.indexOf('data-slate-placeholder') < 0) return [];
        return [{ remove() { current = current.replace(placeholder, ''); } }];
      },
      get innerText() { return current; },
    };
  };
  return element;
}

function surfaceDocument(options = {}) {
  const root = node({}, { extra: {} });
  const newTaskButton = node({}, {
    className: options.newTaskSelected ? 'agents-new-task-button is-selected' : 'agents-new-task-button',
    text: '新建任务',
    rect: { width: 255, height: 32, top: 80, left: 12, bottom: 112, right: 267 },
  });
  const editor = composer(options.composerText || '', '一起改变世界，@ 引用资源，/调用技能与指令');
  const main = node({}, { extra: {} });
  main.querySelector = (selector) => (/contenteditable|textarea/.test(selector) ? editor : null);
  root.querySelector = (selector) => {
    if (selector === 'button.agents-new-task-button') return newTaskButton;
    if (selector === '[data-cb-composer-main]') return main;
    return null;
  };
  const pane = options.conversationId ? node({ 'data-conversation-id': options.conversationId }) : null;
  const row = options.conversationId ? node({ 'data-conversation-id': options.conversationId }, { className: 'agents-conversation-row is-selected' }) : null;
  return {
    map: {
      '#codebuddy-agents-container': [root],
      '.agents-split-pane[data-conversation-id]': pane ? [pane] : [],
      '.agents-conversation-main[data-conversation-id]': [],
      '.agents-conversation-row.is-selected[data-conversation-id]': row ? [row] : [],
    },
    editor,
    newTaskButton,
  };
}

test('CodeDaddy 新建任务页：is-selected 的新建按钮 + 输入框，草稿文字不含占位符', () => {
  const fake = surfaceDocument({ newTaskSelected: true, composerText: '用户草稿' });
  const doc = queryMap(fake.map);
  const expression = surfaceExpression(false);
  const result = new Function('document', 'getComputedStyle', 'return ' + expression)(doc, () => ({ display: 'block', visibility: 'visible' }));
  assert.equal(result.newTaskReady, true);
  assert.equal(result.hasComposer, true);
  assert.equal(result.ready, true);
  assert.equal(result.composerText, '用户草稿');
  assert.equal(result.button, null);
});

test('CodeDaddy 会话页：未选中新建任务时给出新建按钮坐标与当前会话 id', () => {
  const fake = surfaceDocument({ newTaskSelected: false, conversationId: 'conv-42' });
  const doc = queryMap(fake.map);
  const expression = surfaceExpression(false);
  const result = new Function('document', 'getComputedStyle', 'return ' + expression)(doc, () => ({ display: 'block', visibility: 'visible' }));
  assert.equal(result.newTaskReady, false);
  assert.equal(result.conversationId, 'conv-42');
  assert.deepEqual(result.button, { x: 139.5, y: 96 });
  assert.equal(result.composerText, '');
});

function receiptDocument(options = {}) {
  const root = node({}, { extra: {} });
  const users = (options.userIds || []).map((id) => node({ 'data-discussion-message-type': 'user', 'data-discussion-message-id': id }));
  const assistants = (options.assistants || []).map((item) => node({
    'data-discussion-message-type': 'assistant',
    'data-discussion-message-id': item.id,
    'data-message-request-id': item.requestId,
  }, { text: item.text || '' }));
  const stop = options.streaming ? [node({ 'aria-label': '点击停止 · 连按两次 Esc' })] : [];
  const messageQueries = (selector) => {
    if (selector === '[data-discussion-message-type="user"][data-discussion-message-id]') return users;
    if (selector === '[data-discussion-message-type="assistant"][data-discussion-message-id]') return assistants;
    if (selector === '[aria-label*="点击停止"]') return stop;
    return [];
  };
  const pane = options.conversationId ? node({ 'data-conversation-id': options.conversationId }, { extra: { querySelectorAll: messageQueries } }) : null;
  const main = node({}, { extra: { closest: () => pane } });
  root.querySelector = (selector) => (selector === '[data-cb-composer-main]' ? main : null);
  root.querySelectorAll = messageQueries;
  return queryMap({
    '#codebuddy-agents-container': [root],
    '.agents-split-pane[data-conversation-id]': pane ? [pane] : [],
    '.agents-conversation-main[data-conversation-id]': [],
    '.agents-conversation-row.is-selected[data-conversation-id]': [],
  });
}

function probe(documentValue, expected = null) {
  return new Function('document', 'return (' + probeCodeBuddySessionReceipt.toString() + ')(' + JSON.stringify(expected) + ')')(documentValue);
}

test('CodeDaddy 回执：生成中 busy 且未完成，停止后完成并带上助手标识', () => {
  const streaming = probe(receiptDocument({
    conversationId: 'conv-a',
    userIds: ['user-1'],
    assistants: [{ id: 'asst-1', requestId: 'req-1', text: '正在生成' }],
    streaming: true,
  }), { userMessageId: 'user-1', requestId: '' });
  assert.equal(streaming.conversationId, 'conv-a');
  assert.equal(streaming.userMessageId, 'user-1');
  assert.equal(streaming.assistantId, 'asst-1');
  assert.equal(streaming.requestId, 'req-1');
  assert.equal(streaming.busy, true);
  assert.equal(streaming.complete, false);

  const done = probe(receiptDocument({
    conversationId: 'conv-a',
    userIds: ['user-1'],
    assistants: [{ id: 'asst-1', requestId: 'req-1', text: '2' }],
  }), { userMessageId: 'user-1', requestId: '' });
  assert.equal(done.busy, false);
  assert.equal(done.complete, true);
  assert.ok(done.textLength > 0);
  assert.equal(receiptState({ conversationId: 'conv-a', userMessageId: 'user-1', requestId: '', baselineAssistantId: '' }, done).ok, true);
});

test('CodeDaddy 回执：没有助手消息时不判完成，没有 Agents 容器返回 null', () => {
  const empty = probe(receiptDocument({ conversationId: 'conv-a', userIds: ['user-1'] }));
  assert.equal(empty.assistantId, '');
  assert.equal(empty.complete, false);
  assert.equal(probe(queryMap({})), null);
});

test('CodeDaddy 回执：只读当前可见 pane 的消息，隐藏会话不混入', () => {
  // 同一个窗口会同时挂载多个会话；根容器里还有另一会话的消息，必须被忽略。
  const doc = receiptDocument({ conversationId: 'conv-a', userIds: ['user-a'], assistants: [{ id: 'asst-a', requestId: 'req-a', text: 'ok' }] });
  const root = doc.querySelector('#codebuddy-agents-container');
  const hiddenUser = node({ 'data-discussion-message-type': 'user', 'data-discussion-message-id': 'user-hidden' });
  const originalAll = root.querySelectorAll;
  root.querySelectorAll = (selector) => (selector === '[data-discussion-message-type="user"][data-discussion-message-id]'
    ? [hiddenUser].concat(originalAll(selector))
    : originalAll(selector));
  const snapshot = probe(doc, { userMessageId: 'user-a', requestId: '' });
  assert.equal(snapshot.userMessageId, 'user-a');
  assert.equal(snapshot.conversationId, 'conv-a');
});

test('CodeDaddy 发送按钮：在 [data-cb-composer-main] 内按 aria-label 解析，忽略面板按钮', () => {
  const send = node({ role: 'button', 'aria-label': '发送 · Enter' });
  const container = node({}, { extra: {} });
  container.querySelectorAll = () => [send];
  const doc = queryMap({ '[data-cb-composer-main]': [container] });
  assert.equal(compat.findCodeBuddySendButton(doc), send);

  const panelSend = node({ role: 'button', 'aria-label': '发送 · Enter' });
  panelSend.closest = (selector) => (selector === '.wbs-root,.wbs-stash-inline' ? {} : null);
  const panelContainer = node({}, { extra: {} });
  panelContainer.querySelectorAll = () => [panelSend];
  assert.equal(compat.findCodeBuddySendButton(queryMap({ '[data-cb-composer-main]': [panelContainer] })), null);
});

test('daemon 按 profile kind 分叉到 CodeDaddy 适配', () => {
  const surfaceReader = extract('async function readAutomationAgentSurface', '// 归一化工作目录');
  assert.match(surfaceReader, /isCodeBuddyProfile\(\)\s*\?\s*automationCodeBuddySurfaceExpression/);
  const ensure = extract('async function ensureAutomationNewTask', 'let automationAgentCreating');
  assert.match(ensure, /if \(isCodeBuddyProfile\(\)\) return ensureCodeBuddyNewTask\(options\)/);
  const codeBuddySurface = extract('function automationCodeBuddySurfaceExpression', 'async function readAutomationAgentSurface');
  assert.match(codeBuddySurface, /button\.agents-new-task-button/);
  assert.match(codeBuddySurface, /\[data-cb-composer-main\]/);
  assert.match(codeBuddySurface, /agents-conversation-row\.is-selected/);
  const sessionBlock = extract('const sessionAction = async (op, detail) =>', 'const completionReport = async');
  assert.match(sessionBlock, /session:model:unsupported/);
  const readSessionBlock = extract('let lastReceipt = null;', 'const sessionAction = async');
  assert.match(readSessionBlock, /probeCodeBuddySessionReceipt/);
  const sendBlock = extract('async function sendStashToComposer(record)', 'function fetchResource(');
  assert.match(sendBlock, /codebuddy-agents-send-button/);
  assert.match(sendBlock, /data-cb-composer-main/);
});
