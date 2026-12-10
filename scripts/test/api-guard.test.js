'use strict';

// uid 越界写入、非 /api 路由的 Host 校验、以及 WorkBuddy 5.13 登录凭据新位置的
// 选择顺序。daemon 不便在单测里真启动，涉及路由的约束用源码断言锁住实现位置与
// 分支方向；路径选择则直接调用纯函数，用临时目录构造迁移前后的场景。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const { isAllowedApiHost } = require('../api-host.js');
const { applyWorkBuddyTarget } = require('../profiles.js');
const target = require('../workbuddy-target.js');

const root = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const UID_LITERAL = '/^[A-Za-z0-9_-]{1,128}$/';
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function routeBlock(marker) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = daemon.match(new RegExp(`if \\(req\\.method === 'POST' && p === '${escaped}'\\) \\{[\\s\\S]*?\\n  \\}`));
  assert.ok(match, `${marker} 路由必须存在`);
  return match[0];
}

function tempDir() {
  // darwin/linux 目标必须用 posix 绝对路径校验；Windows 上把 C:\... 转成 C:/...
  // 既满足 posix.isAbsolute，也能继续被 fs 正常访问。
  return fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-guard-')).replace(/\\/g, '/');
}

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
}

test('uid 校验：/api/switch 在任何账号文件读取前拒绝 ../', () => {
  const block = routeBlock('/api/switch');
  const guard = block.indexOf(`if (!${UID_LITERAL}.test(uid))`);
  assert.ok(guard >= 0, '/api/switch 必须用与 /api/delete 相同的 uid 字符集校验');
  assert.match(block.slice(guard), /json\(res, 400, \{ ok: false, error: 'uid 格式无效' \}\)/);
  assert.ok(guard < block.indexOf('beginRendererReloadPriority'), 'uid 校验必须在切换动作之前');
  assert.equal(UID_RE.test('../escape'), false);
  assert.equal(UID_RE.test('..'), false);
  assert.equal(UID_RE.test('a/b'), false);
  assert.equal(UID_RE.test('ok-uid_1'), true);
});

test('uid 校验：/api/accounts/import 两条导入路径都在写盘前拒绝越界 accountId', () => {
  const block = routeBlock('/api/accounts/import');
  const guards = block.split(`if (!${UID_LITERAL}.test(uid))`).length - 1;
  assert.ok(guards >= 2, 'plain-json 与加密导出两条路径都必须校验 accountId 推导出的 uid');
  const firstWrite = block.indexOf("fs.writeFileSync(tmp, JSON.stringify(normalized)");
  const firstGuard = block.indexOf(`if (!${UID_LITERAL}.test(uid))`);
  assert.ok(firstGuard >= 0 && firstGuard < firstWrite, 'accountId 校验必须早于任何写盘');
  assert.match(block.slice(firstGuard, firstGuard + 160), /json\(res, 400, \{ ok: false, error: '账号标识无效' \}\)/,
    'plain-json 路径校验失败必须返回 400');
  assert.match(block, /suppliedUid/);
});

test('非 /api 路由在进入状态页/壁纸处理前做 Host 校验并返回 403 纯文本', () => {
  const start = daemon.indexOf('function startServer()');
  assert.ok(start >= 0);
  const hostGuard = daemon.indexOf('if (!isAllowedApiHost(req.headers.host))', start);
  const apiEntry = daemon.indexOf("String(req.url || '').startsWith('/api/')", start);
  assert.ok(hostGuard >= 0, 'server 入口必须统一校验 Host');
  assert.ok(apiEntry > hostGuard, 'Host 校验必须早于 handleApi / 非 API 路由处理');
  const guardBlock = daemon.slice(hostGuard, hostGuard + 200);
  assert.match(guardBlock, /res\.writeHead\(403, \{ 'Content-Type': 'text\/plain; charset=utf-8' \}\)/);
  assert.match(guardBlock, /res\.end\('forbidden'\)/);
});

test('Host 校验函数只放行 loopback，DNS rebinding 域名被拒', () => {
  assert.equal(isAllowedApiHost('127.0.0.1:47832'), true);
  assert.equal(isAllowedApiHost('localhost:47832'), true);
  assert.equal(isAllowedApiHost('[::1]:47832'), true);
  assert.equal(isAllowedApiHost('::1'), true);
  assert.equal(isAllowedApiHost(''), false, '缺失 Host 必须拒绝');
  assert.equal(isAllowedApiHost('evil.example.com'), false);
  assert.equal(isAllowedApiHost('127.0.0.1.evil.example:47832'), false);
});

test('自动推导 authFile：新位置（文件或 .migrated）优先，未迁移仍用旧路径', () => {
  const home = tempDir();
  let legacy;
  let migrated;
  let options;
  if (process.platform === 'win32') {
    // 通用企业分支用 win32 的 path 拼装；darwin/linux 分支在 Windows 主机上会被
    // 平台内建的 path.join 混入反斜杠，故这里按运行平台选择对应的分支断言。
    const localAppData = tempDir();
    const authDir = path.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    legacy = path.join(authDir, 'workbuddy-desktop-workbuddy.info');
    migrated = path.join(home, '.workbuddy', 'auth', 'workbuddy-desktop-workbuddy.info');
    options = { binary: 'C:\\Apps\\WorkBuddy\\WorkBuddy.exe', profileId: 'workbuddy-cn', platform: 'win32', home, localAppData };
  } else {
    const appSupport = path.posix.join(home, 'Library', 'Application Support');
    legacy = path.posix.join(appSupport, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
    migrated = path.posix.join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info');
    options = { binary: '/Applications/WorkBuddy.app/Contents/MacOS/Electron', profileId: 'workbuddy-cn', platform: 'darwin', home };
  }
  touch(legacy);
  assert.equal(target.buildTargetFromBinary(options).authFile, legacy, '未迁移时沿用旧 CodeBuddyExtension 路径');
  touch(`${migrated}.migrated`);
  assert.equal(target.buildTargetFromBinary(options).authFile, migrated, '存在 .migrated 标记时优先新位置');
  touch(migrated);
  assert.equal(target.buildTargetFromBinary(options).authFile, migrated, '新位置有文件时优先新位置');
});

test('自动推导 authFile：AI 端与 Linux 企业目标同样优先新位置', {
  skip: process.platform === 'win32' ? 'darwin/linux 分支按 posix 拼装路径，在 Windows 主机上改由 win32 通用分支用例覆盖' : false,
}, () => {
  const home = tempDir();
  const migratedAi = path.posix.join(home, '.workbuddy-ai', 'auth', 'workbuddy-desktop-ai.info');
  touch(migratedAi);
  assert.equal(target.buildTargetFromBinary({
    binary: '/Applications/WorkBuddy AI.app/Contents/MacOS/Electron',
    profileId: 'workbuddy-ai',
    platform: 'darwin',
    home,
  }).authFile, migratedAi);

  const linuxRoot = tempDir();
  touch(path.posix.join(linuxRoot, 'auth', 'workbuddy-desktop.info'));
  assert.equal(target.buildTargetFromBinary({
    binary: '/opt/WorkBuddy/workbuddy',
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    platform: 'linux',
    home,
    xdgDataHome: tempDir(),
    dataRoot: linuxRoot,
  }).authFile, path.posix.join(linuxRoot, 'auth', 'workbuddy-desktop.info'));
});

test('显式配置的 authFile 不被自动推导覆盖', () => {
  const explicit = '/custom/pinned.info';
  const applied = applyWorkBuddyTarget(
    { authFile: '/default/new.info', kind: 'workbuddy', capabilities: {} },
    { configured: true, clientType: 'enterprise', binary: '/opt/WorkBuddy/workbuddy', authFile: explicit },
  );
  assert.equal(applied.authFile, explicit, 'workbuddy-target.json 显式 authFile 必须原样生效');

  const home = tempDir();
  const pinned = path.posix.join(home, 'custom', 'pinned.info');
  touch(path.posix.join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info'));
  if (process.platform !== 'win32') {
    assert.equal(target.buildTargetFromBinary({
      binary: '/opt/WorkBuddy/workbuddy',
      clientType: 'enterprise',
      profileId: 'workbuddy-cn',
      platform: 'linux',
      home,
      xdgDataHome: tempDir(),
      dataRoot: path.posix.join(home, '.workbuddy'),
      authFile: pinned,
    }).authFile, pinned);
  }
});

test('relaunch-with-cdp.sh 的账号恢复默认凭据优先新位置', () => {
  const script = fs.readFileSync(path.join(root, 'relaunch-with-cdp.sh'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(script, /workbuddy_default_auth\(\)/);
  assert.match(script, /AUTH_DEFAULT="\$\(workbuddy_default_auth "\$HOME\/\.workbuddy" workbuddy-desktop\.info /);
  assert.match(script, /AUTH_DEFAULT="\$\(workbuddy_default_auth "\$HOME\/\.workbuddy-ai" workbuddy-desktop-ai\.info /);
  assert.doesNotMatch(script, /AUTH_DEFAULT="\$HOME\/Library\/Application Support\/CodeBuddyExtension\/Data\/Public\/auth\/workbuddy-desktop/);
});

// readBody / json 依赖 daemon 的运行作用域，单测不方便启动整个服务；把真实实现
// 原样放进沙箱，用假 req/res 验证「非法 JSON 返回 400，合法 body 行为不变」。
function apiBodySandbox() {
  const bodyStart = daemon.indexOf('const MAX_READ_BODY_BYTES');
  const readStart = daemon.indexOf('function readBody(req) {', bodyStart);
  const readEnd = daemon.indexOf('\n}', readStart) + 2;
  const jsonStart = daemon.indexOf('function json(res, code, obj) {');
  const jsonEnd = daemon.indexOf('\n}', jsonStart) + 2;
  assert.ok(bodyStart >= 0 && readStart > bodyStart && readEnd > readStart, 'readBody 实现必须可定位');
  assert.ok(jsonStart > 0 && jsonEnd > jsonStart, 'json 实现必须可定位');
  const { VIDEO_MAX_BYTES } = require('../wallpaper-video.js');
  const sandbox = { Buffer, setImmediate };
  vm.createContext(sandbox);
  vm.runInContext(
    'const VIDEO_MAX_BYTES = ' + VIDEO_MAX_BYTES + ';\n' +
    daemon.slice(bodyStart, readEnd) + '\n' + daemon.slice(jsonStart, jsonEnd) +
      '\nthis.readBody = readBody; this.json = json;',
    sandbox
  );
  return sandbox;
}

function fakeResponse() {
  return {
    writableEnded: false, destroyed: false, headersSent: false, status: 0, body: '',
    writeHead(code) { this.status = code; },
    end(body) { this.body = String(body || ''); this.writableEnded = true; },
  };
}

async function readRawBody(sandbox, raw) {
  const res = fakeResponse();
  const req = new EventEmitter();
  req.__wbsRes = res;
  const pending = sandbox.readBody(req);
  if (raw) req.emit('data', Buffer.from(raw));
  req.emit('end');
  return { pending, res };
}

test('非法 JSON 请求体返回 400，不会按空 body 继续执行业务', async () => {
  const sandbox = apiBodySandbox();
  const { pending, res } = await readRawBody(sandbox, '{"maxAgeDays":');
  await assert.rejects(pending, (error) => error.statusCode === 400);
  assert.equal(res.__wbsInvalidJsonBody, true, '解析失败必须给响应打标记');
  // cleanup 之类路由在 catch 里可能写 500；标记必须把最终状态强制成 400。
  sandbox.json(res, 500, { ok: false, error: '内部错误' });
  assert.equal(res.status, 400);
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: '请求体不是合法的 JSON' });
});

test('合法 JSON 与空 body 的行为保持不变', async () => {
  const sandbox = apiBodySandbox();
  const invalid = await readRawBody(sandbox, '{"maxAgeDays":7}');
  assert.equal(JSON.stringify(await invalid.pending), '{"maxAgeDays":7}');
  assert.equal(invalid.res.__wbsInvalidJsonBody, undefined);
  const empty = await readRawBody(sandbox, '');
  assert.equal(JSON.stringify(await empty.pending), '{}');
  assert.equal(empty.res.__wbsInvalidJsonBody, undefined);
});

test('恢复会话先断言账号身份，再解除删除标记', () => {
  const block = daemon.match(/p === '\/api\/sessions\/restore'[\s\S]*?return json\(res, 200, \{ ok: true, restored/);
  assert.ok(block, '恢复接口必须存在');
  const guardAt = block[0].indexOf('assertSessionAccountIdentity(row.user_id)');
  const updateAt = block[0].indexOf('UPDATE sessions SET deleted_at = NULL');
  assert.ok(guardAt >= 0, '恢复前必须断言会话归属账号，与删除/清理保持一致');
  assert.ok(guardAt < updateAt, '身份断言必须早于恢复写入');
});
