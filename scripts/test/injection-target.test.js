'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Windows CI 会按 core.autocrlf 检出为 CRLF；统一换行后再做正则提取，
// 否则按 \n 写的边界正则匹配不到，测试文件会在加载期整体失败。
function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
const daemon = readSource('daemon.js');
const block = daemon.match(/\/\/ __wbsInjectionTargetBlockStart([\s\S]*?)\/\/ __wbsInjectionTargetBlockEnd/);
assert.ok(block, 'daemon injection-target pure-function block must exist');
const context = { URL, path, process };
vm.createContext(context);
vm.runInContext(block[1], context);

const profiles = {
  cn: { id: 'workbuddy-cn', kind: 'workbuddy', appPath: '/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy' },
  ai: { id: 'workbuddy-ai', kind: 'workbuddy', appPath: 'C:\\Program Files\\WorkBuddyAI\\WorkBuddyAI.exe' },
  ide: { id: 'codebuddy-cn', kind: 'codebuddy', appPath: '/Applications/CodeBuddy CN.app/Contents/MacOS/CodeBuddy' },
};

test('main-frame cross-origin navigation immediately replaces the cached URL', () => {
  const old = { targetUrl: 'file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', mainFrameId: 'old' };
  const next = context.applyCdpFrameNavigation(old, { id: 'new', url: 'https://evil.example/phish' });
  assert.equal(next.role, 'mainframe');
  assert.equal(next.changed, true);
  assert.equal(next.targetUrl, 'https://evil.example/phish');
  assert.equal(next.mainFrameId, 'new');
});

test('same-document redirects update main URL but ignore child redirects', () => {
  const old = { targetUrl: 'https://www.workbuddy.cn/chat', mainFrameId: 'main' };
  const redirected = context.applyCdpSameDocumentNavigation(old, 'main', 'https://evil.example/');
  assert.equal(redirected.targetUrl, 'https://evil.example/');
  assert.equal(redirected.changed, true);
  const child = context.applyCdpSameDocumentNavigation(old, 'child', 'https://evil.example/');
  assert.equal(child.role, 'subframe');
  assert.equal(child.targetUrl, old.targetUrl);
  assert.equal(child.changed, false);
});

test('trusted cross-origin redirect remains injectable', () => {
  assert.equal(context.isTrustedInjectionUrl('https://www.workbuddy.cn/login?next=/chat', profiles.cn), true);
  assert.equal(context.isTrustedInjectionUrl('https://accounts.workbuddy.ai/login', profiles.ai), true);
  assert.equal(context.isTrustedInjectionUrl('https://www.codebuddy.cn/callback', profiles.ide), true);
});

test('child-frame navigation cannot relabel the main target', () => {
  const old = { targetUrl: 'https://www.workbuddy.cn/chat', mainFrameId: 'main' };
  const next = context.applyCdpFrameNavigation(old, { id: 'child', parentId: 'main', url: 'https://evil.example/' });
  assert.equal(next.role, 'subframe');
  assert.equal(next.changed, false);
  assert.equal(next.targetUrl, old.targetUrl);
  assert.equal(next.mainFrameId, 'main');
});

test('empty and malformed main-frame URLs fail closed', () => {
  for (const url of ['', 'not a url', 'javascript:alert(1)', 'about:blank', 'https://user:pass@workbuddy.cn/']) {
    const next = context.applyCdpFrameNavigation({ targetUrl: 'https://www.workbuddy.cn/', mainFrameId: 'main' }, { id: 'main', url });
    assert.equal(next.targetUrl, url);
    assert.equal(context.isTrustedInjectionUrl(url, profiles.cn), false);
  }
  assert.equal(context.applyCdpFrameNavigation({ targetUrl: 'https://www.workbuddy.cn/', mainFrameId: 'main' }, { id: 'main' }).targetUrl, '');
});

test('file and IDE URLs are confined to the bound installation', () => {
  assert.equal(context.isTrustedInjectionUrl('file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', profiles.cn), true);
  assert.equal(context.isTrustedInjectionUrl('file:///Applications/WorkBuddy.app.evil/agentManager.html', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('file:///C:/Program%20Files/WorkBuddyAI/resources/app.asar/agentManager.html', profiles.ai), true);
  assert.equal(context.isTrustedInjectionUrl('vscode-file://vscode-app/c:/CodeBuddy/workbench.html', profiles.ide), true);
  assert.equal(context.isTrustedInjectionUrl('vscode-file://vscode-app/c:/CodeBuddy/other.html', profiles.ide), false);
  assert.equal(context.isTrustedInjectionUrl('vscode-file://evil/c:/CodeBuddy/workbench.html', profiles.ide), false);
  assert.equal(context.isTrustedInjectionUrl('file://evil/Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('vscode-file://vscode-app/c:/CodeBuddy/workbench.html', profiles.cn), false);
});

test('profile mismatch, custom targets, and sibling domains are rejected', () => {
  assert.equal(context.isTrustedInjectionUrl('https://www.workbuddy.ai/', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('https://workbuddy.cn.evil.example/', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('https://evil.workbuddy.cn/', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('https://www.workbuddy.cn:8443/', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('http://www.workbuddy.cn/', profiles.cn), false);
  assert.equal(context.isTrustedInjectionUrl('https://evil.example/', profiles.cn), false);
  const custom = { id: 'workbuddy-cn', kind: 'workbuddy', customTarget: true, apiHost: 'https://buddy.corp.example', appPath: 'D:/Corp/Buddy/Buddy.exe' };
  assert.equal(context.isTrustedInjectionUrl('https://buddy.corp.example/chat', custom), true);
  assert.equal(context.isTrustedInjectionUrl('https://www.workbuddy.cn/', custom), false);
  assert.equal(context.isTrustedInjectionUrl('file:///D:/Corp/Buddy/resources/app.asar/agentManager.html', custom), true);
});

test('runtime config grants only exact trusted origins', () => {
  const config = context.injectionTargetConfig(profiles.cn);
  assert.deepEqual(Array.from(config.allowedOrigins).sort(), ['https://accounts.workbuddy.cn', 'https://workbuddy.cn', 'https://www.workbuddy.cn']);
  assert.equal(config.installRoot, '/Applications/WorkBuddy.app');
  assert.deepEqual(Array.from(context.injectionTargetConfig({ id: 'workbuddy-cn', customTarget: true, apiHost: 'bad', appPath: '' }).allowedOrigins), []);
});

test('live pre-injection read ignores cached identity and fails closed without CDP', async () => {
  const reader = daemon.match(/async function readCurrentInjectionTarget\([\s\S]*?\n}\n\n\/\*\* 通过 CDP/);
  assert.ok(reader, 'live target reader must exist');
  let calls = 0;
  let live = { url: 'https://evil.example/', isTop: true };
  const sandbox = {
    URL, path, process, PROFILE: profiles.cn, log: () => {},
    // 安装根解析（Windows 自定义盘符 / 版本化布局）由 daemon 侧负责，这里只验证
    // 「每次注入都读实时 URL」这条边界，用 profile 原样兜底。
    injectionTrustProfile: () => profiles.cn,
    cdp: { connected: true, ws: { readyState: 1 }, targetUrl: 'https://www.workbuddy.cn/old' },
    cdpSend: async () => { calls++; return { result: { value: live } }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(block[1] + '\n' + reader[0].replace(/\n\n\/\*\* 通过 CDP$/, ''), sandbox);
  await assert.rejects(sandbox.readCurrentInjectionTarget(), /拒绝注入/);
  assert.equal(sandbox.cdp.targetUrl, 'https://evil.example/');
  assert.equal(calls, 1);
  live = { url: 'https://www.workbuddy.cn/chat', isTop: false };
  await assert.rejects(sandbox.readCurrentInjectionTarget(), /主框架/);
  sandbox.cdp.connected = false;
  await assert.rejects(sandbox.readCurrentInjectionTarget(), /CDP 未连接/);
  assert.equal(calls, 2);
});

test('built injection source embeds URL-only trust config without changing API/CORS transport', () => {
  const build = daemon.match(/const INJECT_SOURCE_FILES = \[[\s\S]*?\nfunction injectWidgetManual\(\)/);
  assert.ok(build, 'buildInjectScript block must exist');
  const source = build[0].replace(/\nfunction injectWidgetManual\(\)$/, '');
  const sandbox = {
    fs, path, URL, __dirname: path.join(__dirname, '..'), process: { platform: 'win32' },
    PROFILE: { ...profiles.cn, capabilities: {}, appName: 'WorkDaddy' },
    injectionTrustProfile: () => ({ ...profiles.cn, capabilities: {}, appName: 'WorkDaddy' }),
    ACTUAL_PORT: 47832, HOST: '127.0.0.1', API_TOKEN: 'test-secret', DAEMON_VERSION: 'test',
    diagnosticsEnabled: () => false, rendererBridgeSource: () => '',
  };
  vm.createContext(sandbox);
  vm.runInContext(block[1] + '\n' + source + '\nthis.built = buildInjectScript();', sandbox);
  assert.ok(sandbox.built.includes('https://www.workbuddy.cn'));
  assert.ok(!sandbox.built.includes('__WBS_INJECTION_TARGET__'));
  assert.ok(sandbox.built.includes("http://127.0.0.1:47832"));
  assert.ok(sandbox.built.includes('test-secret'));
});

test('inject.js runtime guard rejects subframes and untrusted locations before token assignment', () => {
  const inject = readSource('inject.js');
  const guard = inject.match(/var INJECTION_TARGET = __WBS_INJECTION_TARGET__;([\s\S]*?)\n  \/\/ This runs before/);
  assert.ok(guard, 'inject runtime guard must exist before token assignment');
  assert.ok(inject.indexOf('if (!wbsCurrentInjectionTargetIsTrusted()) return;') < inject.indexOf("var WBS_API_TOKEN = '__WBS_API_TOKEN__';"));
  function runtimeGuard(href, isTop, config) {
    const window = {};
    window.top = isTop ? window : {};
    const sandbox = { window, location: { href }, URL };
    vm.createContext(sandbox);
    vm.runInContext('var INJECTION_TARGET = ' + JSON.stringify(config) + ';' + guard[1] + '\nthis.check = wbsCurrentInjectionTargetIsTrusted;', sandbox);
    return sandbox.check();
  }
  const config = context.injectionTargetConfig(profiles.cn);
  assert.equal(runtimeGuard('https://www.workbuddy.cn/chat', true, config), true);
  assert.equal(runtimeGuard('https://evil.example/', true, config), false);
  assert.equal(runtimeGuard('https://www.workbuddy.cn/chat', false, config), false);
  assert.equal(runtimeGuard('', true, config), false);
  assert.equal(runtimeGuard('file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', true, config), true);
});

// 版本化安装（versions/<版本>/）把渲染页面整体移进版本目录，安装根是安装目录
// 还是版本目录都必须仍然成立。四个产品的更新节奏不同，这里只用通配版本号。
test('版本化安装目录下的页面仍然可信，且不放宽到兄弟目录', () => {
  const versioned = 'file:///C:/Program%20Files/WorkBuddyAI/versions/9.9.9/resources/app.asar/agentManager.html';
  assert.equal(context.isTrustedInjectionUrl(versioned, profiles.ai), true);
  // appPath 直接落在版本目录时，安装根下沉一层，判定必须仍然成立。
  const versionedProfile = { ...profiles.ai, appPath: 'C:\\Program Files\\WorkBuddyAI\\versions\\9.9.9\\WorkBuddyAI-app.exe' };
  assert.equal(context.isTrustedInjectionUrl(versioned, versionedProfile), true);
  // 兄弟目录 / 伪装目录不得因此被信任。
  assert.equal(context.isTrustedInjectionUrl('file:///C:/Program%20Files/WorkBuddyAI-evil/versions/9.9.9/resources/app.asar/agentManager.html', profiles.ai), false);
  assert.equal(context.isTrustedInjectionUrl('file:///C:/Program%20Files/Other/versions/9.9.9/resources/app.asar/agentManager.html', profiles.ai), false);
});

// 自定义安装盘（如 D:\工具\WorkBuddy）+ 版本化布局：默认 appPath 不存在，
// 安装根必须能由实际运行目录覆盖，否则注入会被整轮拒绝（面板完全不出现）。
test('显式安装根覆盖缺省 appPath，自定义盘符与版本目录都可注入', () => {
  const page = 'file:///D:/%E5%B7%A5%E5%85%B7/WorkBuddy/versions/5.13.1/resources/app.asar/renderer/index.html';
  const stale = { id: 'workbuddy-cn', kind: 'workbuddy', appPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe' };
  assert.equal(context.isTrustedInjectionUrl(page, stale), false, '缺省 appPath 不得放行自定义盘符');
  const versionRoot = { ...stale, installRoot: 'D:\\工具\\WorkBuddy\\versions\\5.13.1' };
  assert.equal(context.isTrustedInjectionUrl(page, versionRoot), true);
  const installRoot = { ...stale, installRoot: 'D:\\工具\\WorkBuddy' };
  assert.equal(context.isTrustedInjectionUrl(page, installRoot), true);
  assert.equal(context.injectionInstallationRoot(installRoot), 'D:\\工具\\WorkBuddy');
  const sibling = { ...stale, installRoot: 'D:\\工具\\WorkBuddy-evil' };
  assert.equal(context.isTrustedInjectionUrl(page, sibling), false, '兄弟目录不得被信任');
});

test('daemon 注入链路两端都用实时安装根，不直接读静态 PROFILE', () => {
  assert.match(daemon, /isTrustedInjectionUrl\(current\.url, injectionTrustProfile\(\)\)/);
  assert.match(daemon, /JSON\.stringify\(injectionTargetConfig\(trustProfile\)\)/);
  const trust = daemon.match(/function injectionTrustProfile\(\)[\s\S]*?\n}\n/);
  assert.ok(trust, 'injectionTrustProfile 必须存在');
  assert.match(trust[0], /resolveWorkBuddyBinary\(\)/, '安装根必须来自已校验的运行主程序');
  assert.match(trust[0], /PROFILE\.customTarget \|\| PROFILE\.configuredTarget/, '显式配置的 target 不得被覆盖');
});
