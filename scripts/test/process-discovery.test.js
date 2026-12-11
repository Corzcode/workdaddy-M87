'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Windows 客户端的安装目录可以带中文（本机实测 D:\工具\WorkBuddy\...）。进程发现脚本的
// 输出必须是 UTF-8，否则 Node 侧解码成替换字符、realpath 失败，整条解析链会误判为
// 「没有客户端在运行」，注入安装根退回不存在的默认路径并拒绝注入。
function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

test('原生进程查询强制 UTF-8 输出，中文安装目录不会被解码成替换字符', () => {
  const boundary = require('../windows-process-boundary.js');
  const helper = path.win32.join('D:\\工具\\WorkDaddy\\scripts', 'windows-process-boundary.ps1');
  const command = boundary.buildNativeProcessQuery(helper, 'Get-CimInstance Win32_Process');
  assert.match(command, /^\[Console\]::OutputEncoding=\[System\.Text\.Encoding\]::UTF8; /, '首句必须先切 UTF-8 输出编码');
  assert.ok(command.includes("D:\\工具\\WorkDaddy\\scripts\\windows-process-boundary.ps1"), '辅助脚本路径必须原样带入');
  assert.ok(command.trimEnd().endsWith('ConvertTo-Json -Compress -Depth 4'), '仍需输出单行 JSON');
  assert.doesNotMatch(command, /[\r\n]/, '单条 -Command 不能换行，否则 PowerShell 解析失败');
});

test('daemon 的注册表发现是机会性的：查询失败不得中断客户端路径解析', () => {
  const daemon = readSource('daemon.js');
  const resolver = daemon.match(/function resolveWorkBuddyBinary\(\)[\s\S]*?\n}\n/);
  assert.ok(resolver, 'resolveWorkBuddyBinary 必须存在');
  // 本机 HKCU/HKLM 的 App Paths 未注册时 PowerShell 以 exit=1 结束：这类失败只能当
  // 「没发现」，不能抛错，否则便携安装 / 自定义盘符的机器上注入与账号操作一起失效。
  assert.match(resolver[0], /const psCmd = \(cmd\) => \{\s*\/\/[\s\S]*?try \{\s*return execFileSync\('powershell'/,
    '注册表查询必须包在 try/catch 内并返回空串');
  assert.match(resolver[0], /catch \(_\) \{\s*return '';\s*\}/, '查询失败要降级为空结果');
});

test('注入安装根按实际运行的客户端目录解析，显式配置的 target 不受影响', () => {
  const daemon = readSource('daemon.js');
  const fn = daemon.match(/function injectionTrustProfile\(\)[\s\S]*?\n}\n/);
  assert.ok(fn, 'injectionTrustProfile 必须存在');
  assert.match(fn[0], /PROFILE\.customTarget \|\| PROFILE\.configuredTarget/, '显式 target 必须直接沿用配置');
  assert.match(fn[0], /resolveWorkBuddyBinary\(\)/, '安装根必须来自已校验的运行主程序');
  assert.match(fn[0], /installRoot: root/, '解析结果要以 installRoot 覆盖缺省 appPath');
  // 两端（daemon 校验 + 页面内守卫配置）必须用同一份派生 profile，否则页面守卫会
  // 拿旧安装根否掉自己的面板接口。
  assert.match(daemon, /isTrustedInjectionUrl\(current\.url, injectionTrustProfile\(\)\)/);
  assert.match(daemon, /JSON\.stringify\(injectionTargetConfig\(trustProfile\)\)/);
  assert.match(daemon, /injectionInstallationRoot\(trustProfile\)/, '安装根必须参与注入脚本缓存键');
});
