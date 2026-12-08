'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const exitIntent = require('../daemon-exit.js');

const root = path.join(__dirname, '..');

// Windows 检出可能是 CRLF：源码断言的测试必须先归一化，否则只在 CI 上失败。
function readSource(...parts) {
  return fs.readFileSync(path.join(root, ...parts), 'utf8').replace(/\r\n/g, '\n');
}

function temporaryRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('停止意图只在 pid 匹配且未过期时阻止 watchdog 重启', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  const fresh = { reason: 'client-exit', pid: 4321, at: '2026-12-08T09:59:55Z' };
  assert.equal(exitIntent.shouldRestart(fresh, 4321, now), false);

  // pid 不同：是另一个实例留下的文件，不能影响本次重启判断
  assert.equal(exitIntent.shouldRestart(fresh, 9999, now), true);
  // 过期文件：崩溃后遗留，不能永久压制重启
  assert.equal(exitIntent.shouldRestart({ ...fresh, at: '2026-12-08T09:00:00Z' }, 4321, now), true);
  // 热重载：必须重启
  assert.equal(exitIntent.shouldRestart({ reason: 'reload', pid: 4321, at: '2026-12-08T09:59:55Z' }, 4321, now), true);
  // 没有意图 = 崩溃：必须重启
  assert.equal(exitIntent.shouldRestart(null, 4321, now), true);
  // 非法时间戳视为不可信
  assert.equal(exitIntent.shouldRestart({ reason: 'stop', pid: 4321, at: 'not-a-date' }, 4321, now), true);
});

test('意图文件可写入、读取、清理，损坏内容按崩溃处理', t => {
  const dir = temporaryRoot(t);
  const written = exitIntent.writeIntent(dir, 'stop', { source: 'api' });
  assert.equal(written.reason, 'stop');
  assert.equal(written.pid, process.pid);
  const read = exitIntent.readIntent(dir);
  assert.equal(read.reason, 'stop');
  assert.equal(read.pid, process.pid);

  fs.writeFileSync(exitIntent.intentFile(dir), '{not json', 'utf8');
  assert.equal(exitIntent.readIntent(dir), null);
  assert.equal(exitIntent.shouldRestart(exitIntent.readIntent(dir), process.pid, Date.now()), true);

  exitIntent.clearIntent(dir);
  assert.equal(exitIntent.readIntent(dir), null);
});

test('已有其它实例的停止意图时，不覆盖它', t => {
  const dir = temporaryRoot(t);
  fs.writeFileSync(exitIntent.intentFile(dir), JSON.stringify({
    reason: 'client-exit', pid: process.pid + 1, at: new Date().toISOString(),
  }), 'utf8');
  const kept = exitIntent.writeIntentIfAbsent(dir, 'duplicate-lock');
  assert.equal(kept.reason, 'client-exit');
  assert.equal(kept.pid, process.pid + 1);
});

test('客户端退出自停：从未见过客户端不启动计时，见过后按宽限期判定', () => {
  const t0 = Date.now();
  let state = { sawClient: false, absentSince: 0 };
  // 客户端从没出现过（探测不可信）：一直不自停
  state = exitIntent.nextClientAbsence(state, { clientAlive: false }, t0);
  assert.deepEqual(state, { sawClient: false, absentSince: 0 });
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 10 * 60 * 1000, 120000), false);

  // 见过客户端运行后关闭：开始计时
  state = exitIntent.nextClientAbsence(state, { clientAlive: true }, t0);
  assert.deepEqual(state, { sawClient: true, absentSince: 0 });
  state = exitIntent.nextClientAbsence(state, { clientAlive: false }, t0 + 15000);
  assert.equal(state.absentSince, t0 + 15000);
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 15000 + 119000, 120000), false);
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 15000 + 121000, 120000), true);

  // 宽限期内客户端又起来了：计时清零
  state = exitIntent.nextClientAbsence(state, { clientAlive: true }, t0 + 60000);
  assert.deepEqual(state, { sawClient: true, absentSince: 0 });

  // 宽限期设为 0 表示关闭该功能
  assert.equal(exitIntent.shouldStopForClientExit({ sawClient: true, absentSince: 1 }, t0 + 999999, 0), false);
});

test('daemon 用 CDP 与「见过客户端」双重保护，不会在客户端运行时误停', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /cdp\.connected \|\| cdp\.endpointReachable/);
  assert.match(daemon, /clientDebugState\.needsDebugRelaunch/);
  assert.match(daemon, /nextClientAbsence\(state, \{ clientAlive: clientAlive \|\| daemonHasActiveWork\(\) \}/);
  const profiles = readSource('profiles.js');
  // Electron 实体进程名必须被探测到，否则 client.running 永远是 false
  assert.match(profiles, /binaryNames: \['WorkBuddy\.exe', 'WorkBuddy-app\.exe'\]/);
  assert.match(profiles, /WorkBuddyAI-app\.exe/);
});

test('watchdog 按意图决定停止还是重启，不再无条件拉起', () => {
  const watchdog = readSource('watchdog.js');
  assert.match(watchdog, /require\('\.\/daemon-exit\.js'\)/);
  assert.match(watchdog, /exitIntent\.readIntent\(DATA_DIR\)/);
  assert.match(watchdog, /if \(!exitIntent\.shouldRestart\(intent, exitedPid, Date\.now\(\)\)\)/);
  assert.match(watchdog, /watchdog 一并停止/);
  // 退出回调里必须先取 pid 再清空 child，否则意图校验永远拿不到 pid
  const exitBlock = watchdog.slice(watchdog.indexOf("child.on('exit'"), watchdog.indexOf("setTimeout(() => { restartDelay = 3000; }"));
  assert.ok(exitBlock.indexOf('const exitedPid') < exitBlock.indexOf('child = null;'));
});

test('daemon 在客户端退出、显式停止、热重载时写入对应意图', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /const daemonExitIntent = require\('\.\/daemon-exit\.js'\)/);
  assert.match(daemon, /function requestDaemonStop\(reason, detail\)/);
  assert.match(daemon, /requestDaemonStop\('client-exit'/);
  assert.match(daemon, /if \(req\.method === 'POST' && p === '\/api\/shutdown'\)/);
  assert.match(daemon, /writeIntent\(DATA_DIR, 'reload'\)/);
  assert.match(daemon, /writeIntent\(DATA_DIR, 'stop', \{ signal: 'SIGTERM' \}\)/);
  assert.match(daemon, /writeIntentIfAbsent\(DATA_DIR, 'duplicate-lock'\)/);
  // 客户端退出自动收尾必须避开正在跑的批量/更新/自动化任务
  assert.match(daemon, /function daemonHasActiveWork\(\)/);
  assert.match(daemon, /WORKDADDY_CLIENT_EXIT_STOP_MS/);
});

test('后台服务停止入口受 token 保护，且更新中拒绝停止', () => {
  const daemon = readSource('daemon.js');
  const publicPaths = daemon.slice(daemon.indexOf('const PUBLIC_API_PATHS'), daemon.indexOf('function isAllowedApiOrigin'));
  assert.ok(!publicPaths.includes('/api/shutdown'), 'shutdown 不能放进公开路径');
  assert.match(daemon, /更新正在进行中，请等待完成后再停止后台服务/);
  const inject = readSource('inject.js');
  assert.match(inject, /wbs-service-stop-btn/);
  assert.match(inject, /api\('\/api\/shutdown', \{ method: 'POST' \}\)/);
});

test('下载与安装都有进度：总大小未知时用不确定动画，安装阶段用 STAGE 百分比', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /applyStage: updateState\.applyStage \|\| null/);
  assert.match(daemon, /\\bSTAGE\\s\+\(\[a-z\]\[a-z-\]\*\)/);

  const inject = readSource('inject.js');
  assert.match(inject, /function renderUpdateBar\(bar, barFill, pct, indeterminate\)/);
  assert.match(inject, /renderUpdateBar\(bar, barFill, pct, totalBytes <= 0\)/);
  assert.match(inject, /wbs-update-bar-indeterminate/);
  assert.match(inject, /wbs-update-indeterminate/);
  assert.match(inject, /APPLY_STAGE_PCT = \{ stop: 8, backup: 18/);
  assert.match(inject, /renderUpdateBar\(bar, barFill, stagePct, false\)/);

  const apply = readSource('apply-update.ps1');
  for (const stage of ['stop', 'backup', 'install', 'extract', 'copy', 'restart', 'verify']) {
    assert.match(apply, new RegExp('STAGE ' + stage + ' attempt='), stage);
  }
});

test('Windows 防休眠进程随 daemon 退出，不留下永久阻止休眠的 powershell', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /while\(Get-Process -Id " \+ process\.pid \+ " -ErrorAction SilentlyContinue\)/);
  assert.ok(!daemon.includes('while($true){ [WB.WSleep]'));
});
