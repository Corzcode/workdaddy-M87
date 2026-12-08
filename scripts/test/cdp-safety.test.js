'use strict';

// CDP 链路的安全契约：主连接必须有超时与断线兜底，IDE 回落只允许页面级只读命令，
// 真实点击/输入不得因为主连接断开而发到别的窗口。这些约束无法在单测里起真 daemon，
// 因此用源码断言锁住实现位置与分支方向。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function cdpSendBlock() {
  const match = daemon.match(/function cdpSend\(method, params = \{\}, _retry = 0\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'cdpSend 必须存在');
  return match[0];
}

test('主 CDP 请求有单条超时，超时后清理 pending 并 reject', () => {
  const block = cdpSendBlock();
  assert.match(daemon, /const CDP_COMMAND_TIMEOUT_MS = \d+;/, '必须声明主 CDP 单条超时');
  assert.match(block, /const timer = setTimeout\(\(\) => \{[\s\S]*?cdp\.pending\.delete\(id\);[\s\S]*?reject\(new Error\('CDP 请求超时: ' \+ method\)\);/, '超时必须删除 pending 并 reject');
  assert.match(block, /cdp\.pending\.set\(id, \{ resolve, reject, timer \}\);/, 'pending 必须记录 timer 以便响应时清理');
  assert.match(block, /cdp\.pending\.delete\(id\);\s*\n\s*clearTimeout\(timer\);\s*\n\s*reject\(error\);/, '同步发送失败也必须清理 pending');
});

test('主 CDP 断线时 reject 全部在途请求并清空队列', () => {
  const block = daemon.match(/ws\.onclose = \(\) => \{[\s\S]*?\n    \};/);
  assert.ok(block, '主连接 onclose 必须存在');
  assert.match(block[0], /const pending = \[\.\.\.cdp\.pending\.values\(\)\];/, '断线必须取走在途请求');
  assert.match(block[0], /cdp\.pending\.clear\(\);/, '断线必须清空 pending');
  assert.match(block[0], /entry\.reject\(new Error\('CDP 连接已断开'\)\)/, '断线必须 reject 而不是让调用方永久挂起');
  assert.match(block[0], /if \(cdp\.ws && cdp\.ws !== ws\) return;/, '旧连接的迟到 close 不能清掉新连接');
  assert.match(daemon, /if \(p\.timer\) clearTimeout\(p\.timer\);/, '响应到达时必须清理超时计时器');
});

test('IDE 回落只允许页面级方法，Input/Page 命令必须显式失败', () => {
  const whitelist = daemon.match(/const IDE_FALLBACK_METHODS = new Set\(\[([^\]]*)\]\);/);
  assert.ok(whitelist, '必须声明 IDE 回落白名单');
  assert.match(whitelist[1], /'Runtime\.evaluate'/, '主题注入依赖 Runtime.evaluate 回落');
  assert.doesNotMatch(whitelist[1], /'Input\./, 'Input.* 不得隐式回落到 IDE 窗口');
  assert.doesNotMatch(whitelist[1], /'Page\./, 'Page.* 不得隐式回落到 IDE 窗口');
  const block = cdpSendBlock();
  assert.match(block, /if \(!IDE_FALLBACK_METHODS\.has\(method\)\) \{[\s\S]*?不允许回落到 IDE 窗口/, '非白名单方法必须直接拒绝');
});

test('真实点击要求主 CDP 在线，不能落到 workbench', () => {
  const route = daemon.match(/p === '\/api\/cdp-click'[\s\S]*?\n  \}/);
  assert.ok(route, '/api/cdp-click 路由必须存在');
  assert.match(route[0], /if \(!cdp\.ws \|\| cdp\.ws\.readyState !== 1\) \{[\s\S]*?409/, '主 CDP 断开时必须返回可诊断错误');
  assert.ok(route[0].indexOf('主页面 CDP 未连接') < route[0].indexOf("Input.dispatchMouseEvent"), '守卫必须在派发鼠标事件之前');
});

test('主题回落作用于所有已挂载 IDE 窗口', () => {
  assert.match(daemon, /function activeIdePages\(\) \{/, '必须提供多窗口枚举');
  assert.match(daemon, /return Promise\.allSettled\(pages\.map\(\(entry\) => ideSend\(entry, method, params\)\)\)/, '页面级命令必须广播到全部窗口');
  assert.match(daemon, /const fulfilled = results\.find\(\(item\) => item\.status === 'fulfilled'\);/, '单个窗口失败不能让整次主题应用失败');
});

test('/api/themes 返回面板消费的完整契约字段', () => {
  assert.match(daemon, /function themeStatusSnapshot\(\) \{/);
  const block = daemon.match(/function themeStatusSnapshot\(\) \{[\s\S]*?\n\}/);
  assert.ok(block, 'themeStatusSnapshot 必须存在');
  for (const field of ['applied', 'appliedThemeId', 'state', 'retryable', 'reason']) {
    assert.match(block[0], new RegExp(field + ':'), '响应必须包含 ' + field);
  }
  assert.match(block[0], /state: 'applied'/, '已连接时必须返回 applied 态');
  assert.match(block[0], /state: 'saved'/, '未连接或失败时必须返回 saved 态');
  assert.match(daemon, /json\(res, 200, \{ ok: true, themes: listThemes\(\), \.\.\.themeStatusSnapshot\(\) \}\)/, '路由必须使用统一快照');
});
