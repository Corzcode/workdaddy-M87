#!/usr/bin/env node
'use strict';

// 构建矩阵守卫：在 CI 和本地构建前确认「四个产品 → 12 个发布资产」这条链路
// 没有被悄悄改坏。发布过 WorkDaddy-AI / CodeDaddy-CN 旧名别名的客户端只认
// 带连字符的名字，漏掉别名会让老用户永远收不到更新。
//
// 用法：
//   node scripts/check-build-matrix.js [--version x.y.z[.w]] [--json]
//
// 退出码：0 通过；1 校验失败；2 参数错误。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const EXPECTED_PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const LEGACY_ALIASES = { workdaddyai: 'WorkDaddy-AI', codedaddycn: 'CodeDaddy-CN' };
// 这两个模块是 try/catch 可选依赖，缺失时功能降级而不是启动失败。
const OPTIONAL_RUNTIME_FILES = new Set(['package.json.js', 'plist-reader.js']);

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function daemonVersion() {
  const match = read('scripts/daemon.js').match(/^const DAEMON_VERSION = '([^']+)';$/m);
  return match ? match[1] : null;
}

function buildAssetNames(products, version) {
  const names = [];
  for (const id of EXPECTED_PROFILES) {
    const product = products[id];
    if (!product) continue;
    for (const kind of ['Setup', 'Portable']) {
      names.push(`${product.packageName}-${kind}-${version}.${kind === 'Setup' ? 'exe' : 'zip'}`);
    }
    const alias = LEGACY_ALIASES[product.packageName];
    if (alias) {
      for (const kind of ['Setup', 'Portable']) {
        names.push(`${alias}-${kind}-${version}.${kind === 'Setup' ? 'exe' : 'zip'}`);
      }
    }
  }
  return names;
}

function collectRuntimeRequires(entry) {
  const seen = new Set();
  const missing = new Set();
  const list = new Set(require('./profiles.js').BUILD_RUNTIME_FILES);
  const visit = (file) => {
    if (seen.has(file) || !fs.existsSync(path.join(ROOT, 'scripts', file))) return;
    seen.add(file);
    const source = fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8');
    for (const match of source.matchAll(/require\('(\.[^']+)'\)/g)) {
      let target = match[1].replace(/^\.\//, '');
      if (!target.endsWith('.js')) target += '.js';
      if (!list.has(target) && !OPTIONAL_RUNTIME_FILES.has(target)) missing.add(target);
      visit(target);
    }
  };
  visit(entry);
  return { visited: seen, missing: [...missing] };
}

function checkBuildMatrix(options = {}) {
  const profiles = require('./profiles.js');
  const products = profiles.BUILD_PRODUCTS || {};
  const version = options.version || daemonVersion();
  const errors = [];

  if (!version || !VERSION_PATTERN.test(version)) {
    errors.push(`版本号无效: ${version || '(缺失)'}`);
  }

  const ids = Object.keys(products);
  if (ids.length !== EXPECTED_PROFILES.length) {
    errors.push(`构建矩阵必须是 ${EXPECTED_PROFILES.length} 个产品，实际 ${ids.length}: ${ids.join(', ') || '(空)'}`);
  }
  for (const id of EXPECTED_PROFILES) {
    if (!products[id]) errors.push(`缺少产品: ${id}`);
  }
  for (const id of ids) {
    if (EXPECTED_PROFILES.indexOf(id) < 0) errors.push(`出现未登记的产品: ${id}`);
    const product = products[id] || {};
    if (!product.productName) errors.push(`${id}: 缺少 productName`);
    if (!product.packageName) errors.push(`${id}: 缺少 packageName`);
    if (product.packageName && !/^[a-z][a-z0-9]*$/.test(product.packageName)) {
      errors.push(`${id}: 包名必须是小写标识（得到 ${product.packageName}）`);
    }
    if (typeof profiles.packageNameFor === 'function' && product.packageName && profiles.packageNameFor(id) !== product.packageName) {
      errors.push(`${id}: packageNameFor() 与 BUILD_PRODUCTS 不一致`);
    }
  }

  const packageNames = ids.map((id) => products[id] && products[id].packageName).filter(Boolean);
  if (new Set(packageNames).size !== packageNames.length) errors.push('包名必须唯一');

  const assets = version && VERSION_PATTERN.test(version) ? buildAssetNames(products, version) : [];
  if (assets.length && assets.length !== 12) errors.push(`发布资产必须是 12 个，实际 ${assets.length}`);
  if (new Set(assets).size !== assets.length) errors.push('发布资产名重复');

  const runtimeFiles = new Set(profiles.BUILD_RUNTIME_FILES || []);
  for (const required of ['daemon.js', 'inject.js', 'profiles.js', 'update-service.js', 'renderer-api-bridge.js', 'rotation-plan.js']) {
    if (!runtimeFiles.has(required)) errors.push(`BUILD_RUNTIME_FILES 缺少 ${required}`);
  }
  for (const entry of ['daemon.js', 'inject.js', 'update-service.js']) {
    const result = collectRuntimeRequires(entry);
    if (result.missing.length) errors.push(`${entry} 的传递依赖不在构建清单: ${result.missing.join(', ')}`);
  }

  const installer = read('scripts/build-win-installer.ps1');
  const releaseScript = read('scripts/build-win-release.ps1');
  const workflow = read('.github/workflows/release-windows.yml');
  if (!/WorkDaddy-AI/.test(installer) || !/CodeDaddy-CN/.test(installer)) {
    errors.push('build-win-installer.ps1 必须生成 WorkDaddy-AI / CodeDaddy-CN 旧名别名');
  }
  if (!/Copy-Item/.test(installer)) {
    errors.push('build-win-installer.ps1 必须复制旧名别名（含 Portable）');
  }
  if (!/legacyPrefixes/.test(releaseScript) || !/期望 12 个发布资产/.test(workflow)) {
    errors.push('发布流程必须校验 12 个安装包（含旧名别名）');
  }
  if (!/\*-Setup-\*\.exe/.test(workflow) || !/\*-Portable-\*\.zip/.test(workflow)) {
    errors.push('发布流程必须按通配符上传全部 Setup/Portable');
  }

  return {
    ok: errors.length === 0,
    version: version || null,
    profiles: ids,
    assets,
    aliases: LEGACY_ALIASES,
    errors,
  };
}

function main(argv = process.argv.slice(2)) {
  const options = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version' && argv[i + 1]) options.version = argv[++i];
    else if (argv[i] === '--json') json = true;
    else {
      console.error(`未知参数: ${argv[i]}`);
      return 2;
    }
  }
  let result;
  try {
    result = checkBuildMatrix(options);
  } catch (error) {
    console.error(`构建矩阵检查失败: ${error.message}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`构建矩阵 OK: ${result.profiles.length} 个产品，版本 ${result.version}`);
    result.assets.forEach((name) => console.log(`  ${name}`));
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`构建矩阵检查失败: ${error}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkBuildMatrix, buildAssetNames, EXPECTED_PROFILES, LEGACY_ALIASES, OPTIONAL_RUNTIME_FILES };
