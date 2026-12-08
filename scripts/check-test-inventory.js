#!/usr/bin/env node
'use strict';

// 测试清单守卫：只有「会被 CI 和 pre-push 真正执行」的测试才值得入库。
//
// 两条流水线都只按 `scripts/test/*.test.js` 这一个 glob 收集测试，因此：
//   1. `scripts/test/` 顶层只允许 `*.test.js`（以及 fixtures/ 固定数据）；
//   2. 子目录里的 `*.test.js` 会被 glob 静默跳过，等于假覆盖，禁止；
//   3. `scripts/test/` 之外出现 `*.test.js` 永远不会被执行，禁止；
//   4. `.gitignore` 必须继续挡掉非测试文件与临时脚本前缀，否则一次性
//      诊断脚本会被顺手提交进来。
//
// 用法：
//   node scripts/check-test-inventory.js [--json]
//
// 退出码：0 通过；1 校验失败。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TEST_DIR = 'scripts/test';
const FIXTURES = `${TEST_DIR}/fixtures`;
const PRUNE = new Set(['.git', 'node_modules', 'release', 'dist', 'scripts/runtime', 'scratch', 'tmp']);
const REQUIRED_IGNORE = [
  'scripts/test/*',
  '!scripts/test/*.test.js',
  '!scripts/test/fixtures/',
  '!scripts/test/fixtures/**',
];
const REQUIRED_TEMP_PREFIXES = ['scripts/tmp-*', 'scripts/diag-*', 'scripts/measure-*'];

function listFiles(dir = '', out = []) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.gitignore') continue;
    if (PRUNE.has(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      listFiles(rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function isTestFile(rel) {
  return rel.endsWith('.test.js');
}

// `scripts/test/` 的相对路径（不带前缀）；不在该目录内返回 null。
function testDirRel(rel) {
  if (!rel.startsWith(`${TEST_DIR}/`)) return null;
  return rel.slice(TEST_DIR.length + 1);
}

function checkTestInventory() {
  const errors = [];
  const files = listFiles();
  const testsInDir = [];

  for (const rel of files) {
    if (!isTestFile(rel)) continue;
    const inner = testDirRel(rel);
    if (inner === null) {
      errors.push(
        `${rel}: 不在 scripts/test/ 顶层，CI 与 pre-push 的 glob 抓不到，永远不会被执行；` +
        `请移到 scripts/test/ 顶层或删除`
      );
      continue;
    }
    if (inner.includes('/')) {
      errors.push(
        `${rel}: 位于 scripts/test/ 子目录，glob 只匹配顶层，测试会被静默跳过；请移回顶层`
      );
      continue;
    }
    testsInDir.push(rel);
  }

  // scripts/test/ 顶层只允许 *.test.js 与 fixtures/。
  const testAbs = path.join(ROOT, TEST_DIR);
  if (fs.existsSync(testAbs)) {
    for (const entry of fs.readdirSync(testAbs, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const rel = `${TEST_DIR}/${entry.name}`;
      if (entry.isDirectory()) {
        if (rel !== FIXTURES) {
          errors.push(`${rel}: scripts/test/ 下不允许出现子目录（除 fixtures/），否则测试会被 glob 漏掉`);
        }
        continue;
      }
      if (!isTestFile(rel)) {
        errors.push(
          `${rel}: 不是 *.test.js，不会被任何流水线执行；固定数据请放 ${FIXTURES}/，` +
          `一次性脚本请放 release/.cache/tmp/ 或加 tmp-/diag-/measure- 前缀`
        );
      }
    }
  } else {
    errors.push(`${TEST_DIR}: 目录不存在，仓库里没有任何测试`);
  }

  // fixtures/ 只放数据，不能藏测试。
  if (fs.existsSync(path.join(ROOT, FIXTURES))) {
    for (const rel of files) {
      if (rel.startsWith(`${FIXTURES}/`) && isTestFile(rel)) {
        errors.push(`${rel}: fixtures/ 只放固定数据，测试文件必须放 scripts/test/ 顶层`);
      }
    }
  }

  if (!testsInDir.length) errors.push(`${TEST_DIR}: 没有找到任何测试文件，拒绝零测试`);

  // .gitignore 必须继续挡住非测试文件与临时脚本，否则规则会随一次提交失效。
  const ignorePath = path.join(ROOT, '.gitignore');
  const ignore = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
  if (!ignore) {
    errors.push('.gitignore: 缺失，无法阻止临时测试脚本入库');
  } else {
    for (const rule of REQUIRED_IGNORE) {
      if (!ignore.split(/\r?\n/).some((line) => line.trim() === rule)) {
        errors.push(`.gitignore: 缺少 \`${rule}\`，scripts/test/ 的入库白名单会被打破`);
      }
    }
    for (const rule of REQUIRED_TEMP_PREFIXES) {
      if (!ignore.split(/\r?\n/).some((line) => line.trim() === rule)) {
        errors.push(`.gitignore: 缺少 \`${rule}\`，一次性诊断脚本可能被提交`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    tests: testsInDir.sort(),
    count: testsInDir.length,
    errors,
  };
}

function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const unknown = argv.filter((a) => a !== '--json');
  if (unknown.length) {
    console.error(`未知参数: ${unknown.join(' ')}`);
    return 2;
  }

  let result;
  try {
    result = checkTestInventory();
  } catch (error) {
    console.error(`测试清单检查失败: ${error.message}`);
    return 1;
  }

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`测试清单 OK: ${result.count} 个测试文件，全部位于 scripts/test/ 顶层`);
    result.tests.forEach((file) => console.log(`  ${file}`));
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`测试清单检查失败: ${error}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkTestInventory, TEST_DIR, FIXTURES, REQUIRED_IGNORE, REQUIRED_TEMP_PREFIXES };
