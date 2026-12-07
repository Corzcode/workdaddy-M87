'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  compareVersions,
  selectReleaseAsset,
  parseChecksums,
  verifySha256,
  validateAssetUrl,
} = require('../update-service.js');

test('compareVersions 支持 x.y.z 与 x.y.z.w，并忽略前导 v', () => {
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  assert.equal(compareVersions('1.2.4', '1.2.3'), 1);
  assert.equal(compareVersions('1.2.3.1', '1.2.3'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.3.1'), -1);
  assert.equal(compareVersions('5.2.0.10', '5.2.0.2'), 1);
  assert.equal(compareVersions('v5.2.0.2', '5.2.0.2'), 0);
  assert.equal(compareVersions('1.10', '1.9.9'), 1);
});

const PROFILE_PACKAGES = {
  'workbuddy-cn': 'WorkDaddy',
  'workbuddy-ai': 'WorkDaddy-AI',
  'codebuddy-cn': 'CodeDaddy-CN',
  'codebuddy-intl': 'CodeDaddy',
};

function releaseWithAllVariants(version = '9.8.7.6') {
  const assets = [{ name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/x/y/releases/download/v9.8.7.6/SHA256SUMS.txt' }];
  for (const packageName of Object.values(PROFILE_PACKAGES)) {
    assets.push({
      name: `${packageName}-Setup-${version}.exe`,
      browser_download_url: `https://github.com/x/y/releases/download/v${version}/${packageName}-Setup-${version}.exe`,
      size: 1024,
    });
    assets.push({
      name: `${packageName}-Portable-${version}.zip`,
      browser_download_url: `https://github.com/x/y/releases/download/v${version}/${packageName}-Portable-${version}.zip`,
      size: 2048,
    });
  }
  return { tag_name: `v${version}`, assets };
}

test('selectReleaseAsset 为 4 个 profile 的安装版选择 Setup.exe', () => {
  const release = releaseWithAllVariants();
  for (const [profileId, packageName] of Object.entries(PROFILE_PACKAGES)) {
    const asset = selectReleaseAsset(release, { profileId, portable: false });
    assert.ok(asset, `${profileId} 应选中资产`);
    assert.equal(asset.name, `${packageName}-Setup-9.8.7.6.exe`);
  }
});

test('selectReleaseAsset 为 4 个 profile 的便携版选择 Portable.zip', () => {
  const release = releaseWithAllVariants();
  for (const [profileId, packageName] of Object.entries(PROFILE_PACKAGES)) {
    const asset = selectReleaseAsset(release, { profileId, portable: true });
    assert.ok(asset, `${profileId} 应选中资产`);
    assert.equal(asset.name, `${packageName}-Portable-9.8.7.6.zip`);
  }
});

test('selectReleaseAsset 不跨 profile、不跨版本，缺失时返回 null', () => {
  const release = releaseWithAllVariants();
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-cn', portable: false }).name.startsWith('WorkDaddy-Setup-'), true);
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-ai', portable: false }).name.startsWith('WorkDaddy-AI-Setup-'), true);
  assert.equal(selectReleaseAsset({ tag_name: 'v1.0.0', assets: release.assets }, { profileId: 'workbuddy-cn' }), null);
  assert.equal(selectReleaseAsset(release, { profileId: 'unknown-profile' }), null);
  assert.equal(selectReleaseAsset(null, { profileId: 'workbuddy-cn' }), null);
});

test('parseChecksums 解析 SHA256SUMS.txt（含 CRLF 与 * 前缀）', () => {
  const hashA = 'a'.repeat(64).toUpperCase();
  const hashB = 'b'.repeat(64);
  const text = `${hashA}  WorkDaddy-Setup-1.2.3.exe\r\n${hashB} *WorkDaddy-Portable-1.2.3.zip\r\nnot-a-valid-line\r\n`;
  const map = parseChecksums(text);
  assert.equal(map['WorkDaddy-Setup-1.2.3.exe'], hashA.toLowerCase());
  assert.equal(map['WorkDaddy-Portable-1.2.3.zip'], hashB);
  assert.equal(Object.keys(map).length, 2);
  assert.deepEqual(parseChecksums(''), {});
});

test('verifySha256 校验 Buffer 与文件，哈希不匹配返回 false', () => {
  const content = Buffer.from('workdaddy update payload', 'utf8');
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  assert.equal(verifySha256(content, hash), true);
  assert.equal(verifySha256(content, hash.toUpperCase()), true);
  assert.equal(verifySha256(content, 'f'.repeat(64)), false);
  assert.equal(verifySha256(content, 'not-a-hash'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-update-test-'));
  const file = path.join(dir, 'package.zip');
  try {
    fs.writeFileSync(file, content);
    assert.equal(verifySha256(file, hash), true);
    fs.writeFileSync(file, Buffer.from('tampered', 'utf8'));
    assert.equal(verifySha256(file, hash), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(verifySha256(path.join(os.tmpdir(), 'wd-missing-' + Date.now()), hash), false);
});

test('validateAssetUrl 只允许 GitHub 官方 https 下载域名', () => {
  assert.equal(validateAssetUrl('https://github.com/M87shaonv/workdaddy-M87/releases/download/v1/a.exe'), true);
  assert.equal(validateAssetUrl('https://api.github.com/repos/M87shaonv/workdaddy-M87/releases/latest'), true);
  assert.equal(validateAssetUrl('https://objects.githubusercontent.com/github-production-release-asset/a'), true);
  assert.equal(validateAssetUrl('https://release-assets.githubusercontent.com/github-production-release-asset/a'), true);

  assert.equal(validateAssetUrl('http://github.com/a'), false);
  assert.equal(validateAssetUrl('https://evil.com/github.com/a'), false);
  assert.equal(validateAssetUrl('https://github.com.evil.com/a'), false);
  assert.equal(validateAssetUrl('https://gitee.com/a'), false);
  assert.equal(validateAssetUrl('https://github.com@evil.com/a'), false);
  assert.equal(validateAssetUrl('https://github.com:8443/a'), false);
  assert.equal(validateAssetUrl('ftp://github.com/a'), false);
  assert.equal(validateAssetUrl(''), false);
  assert.equal(validateAssetUrl(null), false);
});
