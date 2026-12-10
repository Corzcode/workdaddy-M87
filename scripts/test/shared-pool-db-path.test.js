'use strict';

// 共享池备份与恢复必须走同一个会话库路径来源。CodeDaddy 的 catalog 库是
// <dataRoot>/codebuddy.db，而 profiles.js 的 sessionDb 指向 IDE 会话索引库
// （codebuddy-sessions.vscdb）；两者混用会把 catalog 备份覆盖到 IDE 库上。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { getProfile } = require('../profiles.js');

function readSource(...segments) {
  return fs.readFileSync(path.join(__dirname, '..', ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

const daemon = readSource('daemon.js');
const helper = daemon.match(/function sharedPoolSessionDbPath\(\) \{[\s\S]*?\n\}/);
assert.ok(helper, 'daemon 必须提供唯一的共享池会话库路径 helper');

function sessionDbPathFor(profile) {
  const sandbox = {
    path,
    PROFILE: profile,
    sharedPoolDbFileName: () => profile.capabilities.poolDbName,
    // 会话库路径在 daemon 里经过运行期解析（数据目录被迁移时会自动切换），
    // 这里只需验证 WorkBuddy 走会话库、CodeDaddy 走 catalog 库的分支关系。
    resolveSessionDbPath: () => profile.sessionDb,
  };
  vm.createContext(sandbox);
  vm.runInContext(helper[0] + '\nthis.pick = sharedPoolSessionDbPath;', sandbox);
  return sandbox.pick();
}

test('CodeDaddy 备份/恢复指向 catalog 库，WorkBuddy 保持 sessionDb', () => {
  const codebuddy = getProfile('codebuddy-cn');
  assert.equal(codebuddy.capabilities.poolDbName, 'codebuddy.db');
  assert.equal(
    sessionDbPathFor(codebuddy),
    path.join(codebuddy.dataRoot, 'codebuddy.db'),
    'CodeDaddy 必须备份 ~/.codebuddy/codebuddy.db'
  );
  assert.notEqual(sessionDbPathFor(codebuddy), codebuddy.sessionDb, '不能覆盖 IDE 会话索引库');

  const workbuddy = getProfile('workbuddy-cn');
  assert.equal(workbuddy.capabilities.poolDbName, 'workbuddy.db');
  assert.equal(sessionDbPathFor(workbuddy), workbuddy.sessionDb, 'WorkBuddy 行为必须保持不变');
});

test('启用备份与恢复都使用同一 helper，不再各自拼路径', () => {
  assert.match(helper[0], /PROFILE\.capabilities\.poolDbName === 'codebuddy\.db'/,
    '判定必须来自 capabilities.poolDbName，而不是 kind 或硬编码路径');
  assert.match(helper[0], /path\.join\(PROFILE\.dataRoot, sharedPoolDbFileName\(\)\)/);

  const calls = daemon.match(/(?:backupSharedPoolState|restoreSharedPoolState)\(\{[\s\S]*?\n\s*\}\);/g) || [];
  assert.equal(calls.length, 3, '应覆盖两条启用备份与一条恢复调用');
  for (const call of calls) {
    assert.match(
      call.replace(/\s+/g, ' '),
      /sessionDbPath: sharedPoolSessionDbPath\(\)/,
      '每次备份/恢复都必须使用唯一路径来源: ' + call.split('\n')[0]
    );
  }
  assert.doesNotMatch(daemon, /sessionDbPath: PROFILE\.sessionDb/);
  assert.doesNotMatch(daemon, /path\.join\(PROFILE\.dataRoot, 'codebuddy\.db'\)/,
    '不能再有绕过 helper 的硬编码 catalog 路径');
});
