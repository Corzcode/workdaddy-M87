'use strict';

// 性能守卫：WorkDaddy 常驻在 WorkBuddy/CodeBuddy 的渲染进程与后台进程里，
// 任何「每 30 秒全量重排」「页面隐藏仍轮询」「重复扫描 SQLite」都会直接
// 体现为宿主卡顿。这些断言锁住已经做过的节流点，避免被后续改动悄悄还原。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const daemon = read('daemon.js');
const inject = read('inject.js');

function between(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.notEqual(start, -1, `找不到 ${startNeedle}`);
  const end = source.indexOf(endNeedle, start);
  assert.notEqual(end, -1, `找不到 ${endNeedle}`);
  return source.slice(start, end);
}

test('侧边栏映射接口必须短时缓存并在会话写入后失效', () => {
  assert.match(daemon, /const SIDEBAR_MAPS_CACHE_MS = 15 \* 1000/, '缓存窗口必须显式声明');
  assert.match(daemon, /function invalidateSidebarMapsCache\(\)/, '必须提供失效入口');
  const runBody = between(daemon, 'function sqliteRun(', 'function sqliteTransaction(');
  assert.match(runBody, /invalidateSidebarMapsCache\(\)/, '会话写入必须立刻失效映射缓存');
  const transactionBody = between(daemon, 'function sqliteTransaction(', 'function sqlParamAt(');
  assert.match(transactionBody, /invalidateSidebarMapsCache\(\)/, '事务写入同样要失效缓存');
  const route = between(daemon, "p === '/api/sidebar-groups/maps'", "p === '/api/sessions/workspaces'");
  assert.match(route, /Date\.now\(\) - cached\.at < SIDEBAR_MAPS_CACHE_MS/, '命中缓存时不再查询 SQLite');
  assert.match(route, /const uid = String\(\(currentAccount\(\) \|\| \{\}\)\.uid \|\| ''\)\.trim\(\)/, '账号只解析一次');
});

test('页面轮询在数据未变化时不能重建侧边栏', () => {
  assert.match(inject, /function mapsSignature\(data\)/, '必须有便宜的变化指纹');
  assert.match(inject, /signature === lastMapsSignature && barEl && barEl\.isConnected/, '数据未变且节点仍在时必须早退');
  assert.match(inject, /lastMapsSignature = signature;/, '变化后要记录新指纹');
});

test('页面隐藏时暂停 5 秒级轮询', () => {
  // 可见性判断与真正的读取之间现在还有一层低负载降频，所以不能按「紧邻两行」匹配，
  // 但要保证「先判可见性、再决定跳过、最后才读取」这个顺序没被改掉。
  assert.match(inject, /document\.visibilityState === 'hidden'\) return;[\s\S]{0,240}?refresh\(\);/, '模型状态轮询要尊重可见性');
  assert.match(inject, /document\.visibilityState !== 'visible'\) return;[\s\S]{0,240}?pollSessionDirtySidebar\(\);/, '侧边栏脏标记轮询要尊重可见性');
});

test('毛玻璃内联补丁只在需要时扫描 DOM', () => {
  assert.match(inject, /if \(!glass && !glassComposerPatched\) return;/, '非 nebula 且无历史补丁时必须早退');
  assert.match(inject, /glassComposerPatched = glass && patched > 0;/, '没有命中节点时不能留下 true');
});

test('CodeDaddy 认证备份定时器不能阻止进程退出', () => {
  assert.match(daemon, /nativeAuthBackupTimer\.unref && nativeAuthBackupTimer\.unref\(\)/, '15 秒轮询必须 unref');
});

test('分组隐藏写入必须幂等，避免每次 DOM 变化重写整列属性', () => {
  const block = between(inject, 'function setHidden(', 'function clearHidden(');
  assert.match(block, /getAttribute\('data-wbs-sg-hidden'\) !== '1'/, '已标记过的行不再重复写属性');
  assert.match(block, /el\.style\.display !== 'none'/, '行内样式同样只在变化时写');
});
