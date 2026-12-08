'use strict';

// 构建矩阵：四个产品 → 8 个主产物 + 4 个旧名别名。任何一次改名都必须
// 同时更新客户端识别、安装器复制与发布校验，否则老用户会断更。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { checkBuildMatrix, buildAssetNames, EXPECTED_PROFILES, LEGACY_ALIASES } = require('../check-build-matrix.js');
const profiles = require('../profiles.js');

test('四个产品与 12 个发布资产完全匹配', () => {
  const result = checkBuildMatrix();
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.deepEqual(result.profiles.sort(), [...EXPECTED_PROFILES].sort());
  assert.equal(result.assets.length, 12);
  assert.equal(new Set(result.assets).size, 12, '资产名不能重复');
});

test('AI/CN 必须同时产出新旧两套名字', () => {
  const result = checkBuildMatrix({ version: '9.9.9.9' });
  for (const alias of Object.values(LEGACY_ALIASES)) {
    assert.ok(result.assets.includes(`${alias}-Setup-9.9.9.9.exe`), `${alias} Setup 别名缺失`);
    assert.ok(result.assets.includes(`${alias}-Portable-9.9.9.9.zip`), `${alias} Portable 别名缺失`);
  }
  assert.deepEqual(Object.keys(LEGACY_ALIASES).sort(), ['codedaddycn', 'workdaddyai']);
});

test('资产清单与 BUILD_PRODUCTS/packageNameFor 同源', () => {
  const products = profiles.BUILD_PRODUCTS;
  const names = buildAssetNames(products, '1.2.3');
  for (const id of EXPECTED_PROFILES) {
    assert.equal(products[id].packageName, profiles.packageNameFor(id), `${id}: 包名必须只有一个来源`);
    assert.ok(names.includes(`${products[id].packageName}-Setup-1.2.3.exe`), `${id}: 缺少 Setup`);
    assert.ok(names.includes(`${products[id].packageName}-Portable-1.2.3.zip`), `${id}: 缺少 Portable`);
  }
  assert.equal(names.length, 12);
});

test('非法版本直接判定失败，而不是产出半套资产', () => {
  const result = checkBuildMatrix({ version: 'vNext' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('版本号无效')));
});

test('BUILD_RUNTIME_FILES 覆盖运行时传递依赖', () => {
  const result = checkBuildMatrix();
  assert.equal(result.ok, true, result.errors.join('; '));
  const files = new Set(profiles.BUILD_RUNTIME_FILES);
  for (const required of ['daemon.js', 'inject.js', 'update-service.js', 'rotation-plan.js']) {
    assert.ok(files.has(required), `${required} 必须随包发布`);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'check-powershell.ps1')));
});

test('validateBuildInputs 以仓库根目录为输入，清单相对 scripts/ 解析', () => {
  const repoRoot = path.join(__dirname, '..', '..');
  assert.equal(profiles.validateBuildInputs(repoRoot, 'windows'), true);
  assert.equal(profiles.validateBuildInputs(repoRoot, 'macos'), true);
  assert.throws(() => profiles.validateBuildInputs(repoRoot, 'linux'), /未知构建平台/);
});
