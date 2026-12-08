'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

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
