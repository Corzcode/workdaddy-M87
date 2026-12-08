'use strict';

// 自动更新纯函数模块：版本比较、Release 资产选择、SHA256SUMS 解析、
// 哈希校验与下载地址白名单。不依赖 daemon 状态，便于单元测试。

const fs = require('fs');
const crypto = require('crypto');

const PACKAGE_NAMES = {
  'workbuddy-cn': 'WorkDaddy',
  'workbuddy-ai': 'WorkDaddy-AI',
  'codebuddy-cn': 'CodeDaddy-CN',
  'codebuddy-intl': 'CodeDaddy',
};

const ALLOWED_ASSET_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'gitee.com',
]);

function versionParts(version) {
  return String(version == null ? '' : version)
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .split('.')
    .map((part) => {
      const value = parseInt(part, 10);
      return Number.isFinite(value) ? value : 0;
    });
}

// x.y.z / x.y.z.w 比较；忽略前导 v 与预发布后缀，返回 -1 / 0 / 1。
function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(3, left.length, right.length);
  for (let i = 0; i < length; i++) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function releaseVersion(release) {
  const raw = String((release && (release.tag_name || release.name)) || '').trim();
  const match = raw.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
  return match ? match[1] : raw.replace(/^v/i, '');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 按 profile 选择 Release 资产：
//   安装版 *-Setup-<version>.exe；便携版 *-Portable-<version>.zip。
function selectReleaseAsset(release, options) {
  const opts = options || {};
  const packageName = PACKAGE_NAMES[opts.profileId];
  if (!packageName) return null;
  const version = releaseVersion(release);
  if (!version || !Array.isArray(release && release.assets)) return null;
  const suffix = opts.portable ? 'Portable' : 'Setup';
  const ext = opts.portable ? 'zip' : 'exe';
  const pattern = new RegExp(
    '^' + escapeRegExp(packageName) + '-' + suffix + '-' + escapeRegExp(version) + '\\.' + ext + '$',
    'i'
  );
  return release.assets.find((asset) =>
    asset && typeof asset.name === 'string' &&
    typeof asset.browser_download_url === 'string' &&
    pattern.test(asset.name)
  ) || null;
}

// 解析 SHA256SUMS.txt（`<hash>  <filename>`，兼容 sha256sum 的 `*` 前缀与 CRLF）。
function parseChecksums(text) {
  const map = {};
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const match = line.match(/^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/);
    if (!match) continue;
    const name = match[2].trim();
    if (!name || name === '__proto__') continue;
    map[name] = match[1].toLowerCase();
  }
  return map;
}

function normalizeExpectedHex(expectedHex) {
  const text = String(expectedHex == null ? '' : expectedHex).trim().replace(/^sha256:/i, '');
  return /^[a-fA-F0-9]{64}$/.test(text) ? text.toLowerCase() : null;
}

// 校验 Buffer / Uint8Array / 文件路径的 SHA-256 是否与 expectedHex 一致。
// 文件路径走分块读取：安装包上限 500MB，整文件 readFileSync 会让常驻 daemon
// 在更新瞬间吃掉几百 MB 堆内存。
function verifySha256(bufferOrPath, expectedHex) {
  const expected = normalizeExpectedHex(expectedHex);
  if (!expected) return false;
  if (typeof bufferOrPath === 'string' && fs.existsSync(bufferOrPath)) {
    let fd;
    try {
      const hash = crypto.createHash('sha256');
      fd = fs.openSync(bufferOrPath, 'r');
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let read = 0;
      while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, read));
      }
      return hash.digest('hex') === expected;
    } catch (_) {
      return false;
    } finally {
      if (typeof fd === 'number') { try { fs.closeSync(fd); } catch (_) {} }
    }
  }
  let content;
  try {
    if (Buffer.isBuffer(bufferOrPath)) {
      content = bufferOrPath;
    } else if (bufferOrPath instanceof Uint8Array) {
      content = Buffer.from(bufferOrPath.buffer, bufferOrPath.byteOffset, bufferOrPath.byteLength);
    } else if (typeof bufferOrPath === 'string') {
      content = Buffer.from(bufferOrPath);
    } else {
      return false;
    }
  } catch (_) {
    return false;
  }
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  return digest === expected;
}

// 仅允许 GitHub 官方下载链路的 https 地址。
function validateAssetUrl(url) {
  try {
    const parsed = new URL(String(url == null ? '' : url));
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    const hostname = parsed.hostname.toLowerCase();
    // Release 资产会重定向到 GitHub 控制的 CDN；新旧域名都可能出现。
    // 只接受 githubusercontent.com 的子域，避免放行任意第三方域名。
    return ALLOWED_ASSET_HOSTS.has(hostname) || hostname.endsWith('.githubusercontent.com');
  } catch (_) {
    return false;
  }
}

module.exports = {
  PACKAGE_NAMES,
  compareVersions,
  selectReleaseAsset,
  parseChecksums,
  verifySha256,
  validateAssetUrl,
};
