'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const {
  UPDATE_STAGES,
  UPDATE_STAGE_TIMEOUT_MS,
  UPDATE_ATTEMPT_TIMEOUT_MS,
  UPDATE_ATTEMPT_RECEIPT_PREFIX,
  createUpdateAttempt,
  transitionUpdateAttempt,
  failUpdateAttempt,
  getUpdateAttemptTiming,
  getUpdateAttemptProgress,
  isUpdateAttemptActive,
  parseUpdateAttemptReceipts,
  selectReleaseAsset,
} = require('../update-service.js');

const root = path.join(__dirname, '..');
// Windows CI 按 core.autocrlf 把仓库检出成 CRLF；源码断言统一换行后再比较，
// 否则按 \n 写的正则会在 CI 上匹配不到，整个测试文件在加载期就失败。
function readSource(...segments) {
  return fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
const daemon = readSource('daemon.js');
const downloaderBlock = daemon.match(/function downloadUrlToFile\([\s\S]*?\n}\n\nfunction downloadUpdateWindows/);
assert.ok(downloaderBlock, 'shared update downloader must exist');
const downloaderSource = downloaderBlock[0].replace(/\n\nfunction downloadUpdateWindows$/, '');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-update-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeHttps(responses) {
  const calls = [];
  return {
    calls,
    get(url, options, callback) {
      calls.push(url);
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.destroy = () => {};
      const response = responses.shift();
      assert.ok(response, 'unexpected download request: ' + url);
      process.nextTick(() => {
        const stream = new PassThrough();
        stream.statusCode = response.statusCode || 200;
        stream.headers = response.headers || {};
        callback(stream);
        if (response.stall) return;
        stream.end(response.body || Buffer.alloc(0));
      });
      return request;
    },
  };
}

function loadDownloader(https) {
  const sandbox = {
    fs,
    path,
    URL,
    require: (name) => {
      assert.equal(name, 'https');
      return https;
    },
    DAEMON_VERSION: 'test',
    UPDATE_STALL_TIMEOUT: 90000,
    UPDATE_MAX_DOWNLOAD_BYTES: 500 * 1024 * 1024,
    validateAssetUrl: (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' && ['github.com', 'objects.githubusercontent.com', 'gitee.com'].includes(parsed.hostname);
      } catch (_) { return false; }
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(downloaderSource + '\nthis.download = downloadUrlToFile;', sandbox);
  return sandbox.download;
}

test('shared downloader follows only whitelisted redirects and writes the final body', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([
    { statusCode: 302, headers: { location: 'https://objects.githubusercontent.com/asset' } },
    { body: Buffer.from('verified-package') },
  ]);
  const result = await loadDownloader(https)('https://github.com/release/asset', dest);
  assert.equal(result.size, 16);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'verified-package');
  assert.equal(https.calls.length, 2);
});

test('shared downloader rejects an off-allowlist redirect before making a second request', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ statusCode: 302, headers: { location: 'https://evil.example/asset' } }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest), /白名单/);
  assert.equal(https.calls.length, 1);
  assert.equal(fs.existsSync(dest), false);
});

test('shared downloader enforces the byte limit while streaming and removes the partial', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ body: Buffer.alloc(32, 1) }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest, { maxBytes: 8 }), /大小限制/);
  assert.equal(fs.existsSync(dest), false);
});

test('shared downloader removes a zero-byte response instead of leaving a partial', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ body: Buffer.alloc(0) }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest, { maxBytes: 8 }), /下载文件为空/);
  assert.equal(fs.existsSync(dest), false);
});

test('shared downloader rejects oversized content-length before writing a body', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ headers: { 'content-length': '64' }, body: Buffer.alloc(64) }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest, { maxBytes: 8 }), /大小限制/);
  assert.equal(fs.existsSync(dest), false);
});

test('macOS download path reuses the bounded downloader and requires SHA-256 for every source', () => {
  assert.match(daemon, /return downloadUrlToFile\(updateState\.dmgUrl, tempTarget/);
  assert.doesNotMatch(daemon, /Gitee 镜像未提供 SHA-256，跳过完整性校验/);
  assert.match(daemon, /if \(!expectSha\) \{\s*\/\/ GitHub 与 Gitee 镜像都必须提供可信摘要/);
});

test('offline update cache accepts both old and new SHA-256 field names', () => {
  assert.match(daemon, /normalizeAssetSha256\(c\.dmgSha256\) \|\| normalizeAssetSha256\(c\.assetSha256\)/);
  assert.match(daemon, /dmgSha256: updateState\.dmgSha256/);
  assert.match(daemon, /updateState\.dmgSha256 = cache\.dmgSha256 \|\| cache\.assetSha256/);
  const updateService = readSource('update-service.js');
  assert.match(updateService, /'gitee\.com'/);
  assert.match(updateService, /hostname\.endsWith\('\.gitee\.com'\)/);
});

test('Windows release assets accept both current and legacy product names', () => {
  const legacyRelease = {
    tag_name: 'v5.2.0.5',
    assets: [
      { name: 'WorkDaddy-AI-Setup-5.2.0.5.exe', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.5/WorkDaddy-AI-Setup-5.2.0.5.exe' },
      { name: 'WorkDaddy-AI-Portable-5.2.0.5.zip', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.5/WorkDaddy-AI-Portable-5.2.0.5.zip' },
      { name: 'CodeDaddy-CN-Setup-5.2.0.5.exe', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.5/CodeDaddy-CN-Setup-5.2.0.5.exe' },
      { name: 'CodeDaddy-CN-Portable-5.2.0.5.zip', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.5/CodeDaddy-CN-Portable-5.2.0.5.zip' },
    ],
  };
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'workbuddy-ai' }).name, 'WorkDaddy-AI-Setup-5.2.0.5.exe');
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'workbuddy-ai', portable: true }).name, 'WorkDaddy-AI-Portable-5.2.0.5.zip');
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'codebuddy-cn' }).name, 'CodeDaddy-CN-Setup-5.2.0.5.exe');
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'codebuddy-cn', portable: true }).name, 'CodeDaddy-CN-Portable-5.2.0.5.zip');

  const currentRelease = {
    tag_name: 'v5.2.0.8',
    assets: [
      { name: 'workdaddyai-Setup-5.2.0.8.exe', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.8/workdaddyai-Setup-5.2.0.8.exe' },
      { name: 'codedaddycn-Portable-5.2.0.8.zip', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.8/codedaddycn-Portable-5.2.0.8.zip' },
    ],
  };
  assert.equal(selectReleaseAsset(currentRelease, { profileId: 'workbuddy-ai' }).name, 'workdaddyai-Setup-5.2.0.8.exe');
  assert.equal(selectReleaseAsset(currentRelease, { profileId: 'codebuddy-cn', portable: true }).name, 'codedaddycn-Portable-5.2.0.8.zip');

  const dmgRelease = {
    tag_name: 'v5.2.0.5',
    assets: [
      { name: 'workdaddyai-5.2.0.5.dmg', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.5/workdaddyai-5.2.0.5.dmg' },
      { name: 'WorkDaddy-AI-5.2.0.5.dmg', browser_download_url: 'https://github.com/M87shaonv/workdaddy-M87/releases/download/v5.2.0.5/WorkDaddy-AI-5.2.0.5.dmg' },
    ],
  };
  assert.equal(selectReleaseAsset(dmgRelease, { profileId: 'workbuddy-ai', dmg: true }).name, 'workdaddyai-5.2.0.5.dmg');
});

test('Windows update check tries GitHub and Gitee with the same sticky source order', () => {
  assert.match(daemon, /const order = updateSourceOrder\(\);/);
  assert.match(daemon, /httpsGet\(source\.api\)/);
  assert.match(daemon, /httpsGetPowerShell\(source\.api, UPDATE_REQ_TIMEOUT\)/);
  assert.match(daemon, /source=\$\{updateState\.source\}/);
  assert.match(daemon, /WBSWITCH_GITEE_REPO/);
});

test('Windows update probes the real profile port family and persisted port', () => {
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /47832, 17832, 27832, 37832/);
  assert.match(apply, /ui-port\.json/);
  assert.doesNotMatch(apply, /\(\[int\]\$Port \+ 1\)/);
});

test('Windows process boundary allows all four products without weakening path checks', () => {
  const boundary = readSource('windows-process-boundary.ps1');
  assert.match(boundary, /\^\(\?i:WorkBuddy\|WorkBuddyAI\|CodeBuddy CN\|CodeBuddy\)\\\.exe\$/);
  assert.match(boundary, /Assert-SameProcessOwner/);
  assert.match(boundary, /Resolve-StrictWindowsPath/);
});

test('manual Setup keeps a pre-install backup and restores it on incomplete installation', () => {
  const installer = readSource('win', 'workdaddy.iss');
  assert.match(installer, /RobocopySetupTree\(AppDir, SetupBackupDir/);
  assert.match(installer, /procedure DeinitializeSetup/);
  assert.match(installer, /SetupBackupMade and not SetupInstallSucceeded/);
  assert.match(installer, /RobocopySetupTree\(SetupBackupDir, AppDir/);
  assert.match(installer, /RenameFile\(AppDir, FailedDir\)/);
  assert.match(installer, /PruneSetupBackups\(\)/);
  assert.equal((installer.match(/procedure CurStepChanged\(/g) || []).length, 1);
  // Inno Pascal Script 的 FindFirst 只有 (FileName, var FindRec) 两个参数，
  // 目录属性常量是 FILE_ATTRIBUTE_DIRECTORY；写成 Delphi 的 faDirectory 会编译失败。
  assert.doesNotMatch(installer, /faDirectory/);
  assert.match(installer, /FindFirst\(ParentDir \+ '\\' \+ Prefix, FindRec\)/);
  assert.match(installer, /FILE_ATTRIBUTE_DIRECTORY/);
  // GetDateTimeString 的分隔符是 Char，空字符串会在编译期报类型错误，必须用 #0。
  assert.doesNotMatch(installer, /GetDateTimeString\('yyyymmddhhnnss', '', ''\)/);
  assert.equal((installer.match(/procedure DeinitializeSetup\(/g) || []).length, 1);
});

// 更新完成后 daemon 会换进程，但版本号可能完全不变（同版本重建包、重发同号
// 补丁、或本地版本已经高于远端）。旧实现只比版本号字符串，于是新 daemon 明明
// 已经起来了，面板仍然判定「还没就绪」，一路停在「启动较慢，请稍候…」直到
// 120 秒超时——用户看到的就是「最后一步卡死，重启也一样」。
test('重启等待用服务身份（pid/buildId）判定完成，不只比版本号', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /function updateServiceReplaced\(/, '必须声明 updateServiceReplaced');
  assert.match(inject, /Number\(status\.pid\) !== Number\(before\.pid\)/, 'pid 变化必须算作换新服务');
  assert.match(inject, /status\.startedAt\) !== Number\(before\.startedAt\)/, '启动时刻变化必须算作换新服务');
  assert.match(inject, /status\.buildId !== before\.buildId/, 'buildId 变化必须算作换新服务');
  assert.match(inject, /if \(replaced \|\| versionChanged\)/, '完成条件必须是「换进程 或 版本变化」');
  // 安装前身份必须落盘：页面重载后内存状态全丢，只有 localStorage 还在。
  assert.match(inject, /localStorage\.setItem\(UPDATE_PENDING_KEY/, '安装前身份必须持久化');
  assert.match(inject, /function resumePendingUpdateCheck\(/, '页面重载后必须能补完成态');
});

test('daemon 的 update-status 暴露重启判定所需的身份字段', () => {
  const block = daemon.slice(daemon.indexOf("if (req.method === 'GET' && p === '/api/update-status')"));
  const body = block.slice(0, block.indexOf('return json(res, 200, status);'));
  assert.match(body, /pid: process\.pid/, 'update-status 必须返回 pid');
  assert.match(body, /startedAt: DAEMON_STARTED_AT/, 'update-status 必须返回启动时刻');
  assert.match(daemon, /const DAEMON_STARTED_AT = Date\.now\(\)/, '必须记录进程启动时刻');
});

test('重启等待有上限且会显示已等待时长', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /if \(!deadline\) deadline = Date\.now\(\) \+ 120000;/, '缺少统一截止时间时必须保留 120 秒兜底');
  assert.match(inject, /if \(Date\.now\(\) <= deadline\) return false;/, '重启等待必须受截止时间约束，避免永久等待');
  assert.match(inject, /已等待 ' \+ waited \+ ' 秒/, '「启动较慢」必须带上已等待时长');
  // clearUpdatePending 在文件里出现 6 次（含函数定义本身），只匹配函数名等于恒真。
  // 必须锁住「安装轮询进入终态」的那两个分支。
  assert.match(
    inject,
    /if \(st\.status === 'error'\) \{\n\s*clearUpdatePending\(\);/,
    '安装失败终态必须清理安装前身份'
  );
  assert.match(
    inject,
    /if \(st\.status === 'done' \|\| updateServiceReplaced\(st, pending\)\) \{\n\s*clearUpdatePending\(\);/,
    '安装完成终态必须清理安装前身份'
  );
});

test('更新尝试用统一截止时间，180/240 秒不再提前终止安装', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const attempt = createUpdateAttempt({ attemptId: 'attempt-1', pid: 123, now });
  assert.equal(attempt.deadlineAt, new Date(now + UPDATE_ATTEMPT_TIMEOUT_MS).toISOString());
  assert.equal(isUpdateAttemptActive(attempt, now + 180000), true);
  assert.equal(isUpdateAttemptActive(attempt, now + 240000), true);

  const installing = transitionUpdateAttempt(attempt, UPDATE_STAGES.INSTALL, { now });
  assert.equal(UPDATE_STAGE_TIMEOUT_MS.install, 600000);
  assert.equal(getUpdateAttemptTiming(installing, now + 180000).stageExpired, false);
  assert.equal(getUpdateAttemptTiming(installing, now + 240000).stageExpired, false);
  assert.equal(getUpdateAttemptTiming(installing, now + 600000).stageExpired, true);
});

test('安装阶段截止时间同时受总 deadlineAt 约束', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const deadlineAt = new Date(now + 240000).toISOString();
  const attempt = createUpdateAttempt({ attemptId: 'attempt-2', now, deadlineAt });
  const installing = transitionUpdateAttempt(attempt, UPDATE_STAGES.INSTALL, { now });
  assert.equal(installing.deadlineAt, deadlineAt);
  assert.equal(installing.stageDeadlineAt, deadlineAt);
  assert.equal(isUpdateAttemptActive(installing, now + 180000), true);
  assert.equal(isUpdateAttemptActive(installing, now + 240000), false);
});

test('PowerShell 阶段预算与 JS 单一契约一致且安装器使用动态等待', () => {
  const apply = readSource('apply-update.ps1');
  const block = apply.match(/\$script:StageTimeoutMs = @\{([\s\S]*?)\n\}/);
  assert.ok(block, 'PowerShell 必须声明统一阶段预算');
  for (const match of block[1].matchAll(/^\s*([a-z]+)\s*=\s*(\d+)\s*$/gm)) {
    assert.equal(Number(match[2]), UPDATE_STAGE_TIMEOUT_MS[match[1]], '阶段预算不一致: ' + match[1]);
  }
  assert.match(apply, /\$script:AttemptTimeoutMs = 1800000/);
  assert.match(apply, /\[string\]\$DeadlineAt = ''/);
  assert.match(apply, /\$installer\.WaitForExit\(\$installWaitMs\)/);
  assert.doesNotMatch(apply, /WaitForExit\(\s*600000\s*\)/);
  assert.doesNotMatch(apply, /for \(\$i = 0; \$i -lt 60; \$i\+\+\)/);
  assert.match(apply, /Set-ApplyStage 'verify'/);
  assert.match(apply, /Wait-ApplyDaemonReady/);
});

test('统一 attempt 回执包含阶段、截止时间、错误与恢复策略', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const started = createUpdateAttempt({ attemptId: 'attempt-3', pid: 456, now });
  const installing = transitionUpdateAttempt(started, UPDATE_STAGES.INSTALL, { now: now + 1000 });
  const failed = failUpdateAttempt(installing, '安装器超时', {
    now: now + 2000,
    errorCode: 'timeout',
    rollbackSucceeded: true,
  });
  const receipt = parseUpdateAttemptReceipts(
    '[apply] old\n[apply] ' + UPDATE_ATTEMPT_RECEIPT_PREFIX + JSON.stringify(failed) + '\n',
    'attempt-3'
  );
  assert.ok(receipt);
  assert.equal(receipt.stage, 'install');
  assert.equal(receipt.stageStartedAt, installing.stageStartedAt);
  assert.equal(receipt.deadlineAt, started.deadlineAt);
  assert.equal(receipt.pid, 456);
  assert.equal(receipt.error, '安装器超时');
  assert.equal(receipt.retryable, true);
  assert.equal(receipt.manualRequired, false);
  assert.equal(receipt.progressKnown, false);
});

test('无回执与回滚失败进入手动处理，可恢复超时允许重试', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const attempt = createUpdateAttempt({ attemptId: 'attempt-4', now });
  const noReceipt = failUpdateAttempt(attempt, '没有终态回执', { errorCode: 'no-receipt', now });
  assert.equal(noReceipt.retryable, false);
  assert.equal(noReceipt.manualRequired, true);
  const rollbackFailed = failUpdateAttempt(attempt, '回滚失败', {
    errorCode: 'timeout',
    rollbackSucceeded: false,
    now,
  });
  assert.equal(rollbackFailed.errorCode, 'rollback-failed');
  assert.equal(rollbackFailed.retryable, false);
  assert.equal(rollbackFailed.manualRequired, true);
});

test('安装、复制和回滚进度未知，完成阶段才报告 100%', () => {
  for (const stage of [UPDATE_STAGES.INSTALL, UPDATE_STAGES.COPY, UPDATE_STAGES.ROLLBACK]) {
    assert.deepEqual(getUpdateAttemptProgress({ stage }), { percent: null, known: false, indeterminate: true });
  }
  assert.deepEqual(getUpdateAttemptProgress({ stage: UPDATE_STAGES.DONE }), { percent: 100, known: true, indeterminate: false });
});

test('VBS 启动失败也写统一回执，watchdog 不抢占活动更新', () => {
  const vbs = readSource('apply-update.vbs');
  assert.match(vbs, /FindArgument\("-LogPath"\)/);
  assert.match(vbs, /FindArgument\("-AttemptId"\)/);
  assert.match(vbs, /FindArgument\("-DeadlineAt"\)/);
  assert.match(vbs, /""stageStartedAt"":/);
  assert.match(vbs, /""deadlineAt"":/);
  assert.match(vbs, /""retryable"":true/);
  assert.match(vbs, /""manualRequired"":false/);
  assert.match(vbs, /ATTEMPT/);
  const watchdog = readSource('watchdog.js');
  assert.match(watchdog, /failUpdateAttempt, isUpdateAttemptActive/);
  assert.match(watchdog, /function reconcileUpdateAttempt\(/);
  assert.match(watchdog, /更新尝试正在运行，watchdog 退出以避免旧版 daemon 抢跑/);
});

test('更新时没有任何子进程把安装目录当作工作目录', () => {
  // wscript 与 PowerShell 都必须离开 <AppDir>\scripts，否则便携版 Move-Item 会因
  // “目录正在使用中”失败；防休眠 PowerShell 在 daemon 被强杀后还会多活 90 秒，
  // 必须显式给它一个安装目录之外的 cwd。
  const vbs = readSource('apply-update.vbs');
  assert.ok(
    vbs.indexOf('shell.CurrentDirectory = shell.ExpandEnvironmentStrings("%TEMP%")') <
      vbs.indexOf('rc = shell.Run(cmd, 0, False)'),
    'VBS 必须先切走工作目录再启动 PowerShell'
  );
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /Set-Location -LiteralPath \$env:TEMP/);
  assert.match(apply, /\[Environment\]::CurrentDirectory = \$env:TEMP/);
  assert.match(
    daemon,
    /spawn\('powershell', \['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps\], \{ stdio: 'ignore', windowsHide: true, cwd: os\.tmpdir\(\) \}\)/
  );
});

test('下载失败按源轮转，不在同一个被墙/404 的 URL 上重试', () => {
  const block = daemon.match(/const mirrors = updateDownloadMirrors\(assetName\);[\s\S]*?updateState\.status = 'verifying';/);
  assert.ok(block, 'Windows 下载必须先从镜像列表取地址');
  assert.match(block[0], /const mirror = mirrors\[\(attempt - 1\) % mirrors\.length\]/, '每次尝试按序换源');
  assert.match(block[0], /downloadAssetWithFallback\(mirror\.url, partPath/, '实际下载必须使用换源后的地址');
  assert.doesNotMatch(
    block[0],
    /downloadAssetWithFallback\(updateState\.dmgUrl, partPath/,
    '不能只在同一个 URL 上重试：GitHub 可查但资产被墙时永远装不上'
  );
  assert.match(daemon, /function buildUpdateMirrors\(candidates, selectedCandidate, selectedAsset\)/, '检查阶段必须收集各源地址');
  assert.match(daemon, /checksumsUrl: candidateChecksumsUrl\(candidate\)/, '每个镜像都要带自己的校验文件地址');
  assert.match(daemon, /mirrors: Array\.isArray\(updateState\.mirrors\) \? updateState\.mirrors : \[\]/, '镜像列表要随检查结果持久化');
});

test('镜像站没发布 SHA256SUMS.txt 时，release notes 里的哈希仍能校验安装包', () => {
  assert.match(daemon, /const knownSha = \/\\b\[a-f0-9\]\{64\}\\b\/i\.test/, '必须先解析已知的 SHA-256');
  assert.match(daemon, /if \(!updateState\.checksumsUrl && !knownSha\) \{/, '只有连哈希都没有时才拒绝');
  assert.match(daemon, /if \(updateState\.checksumsUrl && !validateAssetUrl\(updateState\.checksumsUrl\)\) \{/, '有校验文件时仍要过白名单');
  assert.doesNotMatch(
    daemon,
    /if \(!updateState\.checksumsUrl\) \{\n\s*throw new Error\('发布缺少 SHA256SUMS\.txt，无法校验更新包'\)/,
    '缺少校验文件但有哈希时不能再硬拒绝，否则少一个附件就永远装不上'
  );
  assert.match(daemon, /async function downloadChecksumsMap\(dest, urls, assetName\)/, '校验文件也要支持跨源获取');
  assert.match(daemon, /for \(const item of mirrors\) addChecksums\(item\.checksumsUrl\)/, '缺失时要尝试镜像上的校验文件');
});
