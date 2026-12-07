'use strict';

// 静态校验：/api/client/relaunch 必须走本地 API token 认证，状态页按钮必须携带该 header。
// 认证逻辑内嵌在 daemon.js 的 HTTP 服务器里，这里不启动守护进程，只检查源码结构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8');

function publicApiPaths() {
  const m = /const PUBLIC_API_PATHS = new Set\(\[([\s\S]*?)\]\);/.exec(daemonSource);
  assert.ok(m, '应能在 daemon.js 中找到 PUBLIC_API_PATHS 定义');
  return m[1].split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('\'') || line.startsWith('"'))
    .map((line) => line.replace(/,$/, '').replace(/^['"]|['"]$/g, ''));
}

test('PUBLIC_API_PATHS 不再包含 /api/client/relaunch', () => {
  const paths = publicApiPaths();
  assert.ok(paths.includes('/api/status'), '公开状态路由应仍然存在');
  assert.equal(paths.includes('/api/client/relaunch'), false);
});

test('isApiRequestAuthorized 保持 Origin 校验与 Token 校验分离，且没有 relaunch 旁路', () => {
  const m = /function isApiRequestAuthorized\(req, p\) \{([\s\S]*?)\n\}/.exec(daemonSource);
  assert.ok(m, '应能找到 isApiRequestAuthorized');
  const body = m[1];
  assert.ok(/isAllowedApiOrigin\(origin\)/.test(body), '必须保留 Origin 校验');
  assert.ok(/PUBLIC_API_PATHS\.has\(p\)/.test(body), '必须保留公开路径白名单');
  assert.ok(/hasApiToken\(req\)/.test(body), '必须回落到 token 校验');
  assert.equal(body.includes('/api/client/relaunch'), false, '该路径不得有额外放行分支');
  // 未通过门禁时由 401 拒绝，认证门禁在所有 API 路由之前执行。
  const gate = daemonSource.indexOf('if (!isApiRequestAuthorized(req, p)) {');
  assert.ok(gate > 0, '应能找到 API 认证门禁');
  assert.ok(daemonSource.slice(gate, gate + 300).includes('json(res, 401'), '未授权请求应返回 401');
});

test('状态页重启按钮携带 X-WorkDaddy-Token，且 token 经 JSON 安全转义', () => {
  assert.ok(
    daemonSource.includes(
      'fetch("/api/client/relaunch",{method:"POST",headers:{"X-WorkDaddy-Token":\' + relaunchTokenLiteral'
    ),
    '状态页 fetch 必须带 X-WorkDaddy-Token header'
  );
  assert.ok(daemonSource.includes('const relaunchTokenLiteral = JSON.stringify(API_TOKEN)'), 'token 应经 JSON 序列化');
  assert.ok(daemonSource.includes(".replace(/</g, '\\\\u003c')"), 'token 字面量应转义 <');
  assert.ok(daemonSource.includes(".replace(/>/g, '\\\\u003e')"), 'token 字面量应转义 >');
  assert.ok(daemonSource.includes(".replace(/&/g, '\\\\u0026')"), 'token 字面量应转义 &');
});

test('relaunch 请求不把 token 放进 URL，状态响应不回传 token', () => {
  const relaunchLine = daemonSource.split('\n').find((line) => line.includes('/api/client/relaunch"'));
  assert.ok(relaunchLine, '应能找到状态页 relaunch 请求行');
  assert.equal(/relaunch\?[^"]*token/i.test(relaunchLine), false, 'URL 中不得带 token');

  const start = daemonSource.indexOf("p === '/api/status'");
  const end = daemonSource.indexOf("p === '/api/client/relaunch'");
  assert.ok(start > 0 && end > start, '应能定位 /api/status 路由');
  const statusRoute = daemonSource.slice(start, end);
  assert.equal(/API_TOKEN|token\s*:/i.test(statusRoute), false, '公开状态响应不得回传 token');
});
