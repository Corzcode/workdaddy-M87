#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;

function read(root, name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

function checkReleaseConfig(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, '..'));
  const errors = [];
  const daemon = read(root, 'scripts/daemon.js');
  const readme = read(root, 'README.md');
  const versionMatch = daemon.match(/^const DAEMON_VERSION = '([^']+)';$/m);
  const buildIdMatch = daemon.match(/^const DAEMON_BUILD_ID = '([^']+)';$/m);
  const readmeVersionMatch = readme.match(/^- 当前版本：`([^`]+)`/m);
  const readmeBuildIdMatch = readme.match(/DAEMON_BUILD_ID = (release-[^\s`）]+)/);
  const commandVersion = readme.match(/build-win-release\.ps1\s+-Version\s+(\S+)/);
  const version = versionMatch && versionMatch[1];
  const buildId = buildIdMatch && buildIdMatch[1];

  if (!version || !VERSION_PATTERN.test(version)) {
    errors.push('daemon.js DAEMON_VERSION 缺失或格式无效');
  }
  if (!buildId || !new RegExp('^release-' + (version || 'INVALID') + '(?:-.+)?$').test(buildId)) {
    errors.push(`daemon.js DAEMON_BUILD_ID 与版本 ${version || '(未知)'} 不一致: ${buildId || '(缺失)'}`);
  }
  if (!readmeVersionMatch || readmeVersionMatch[1] !== version) {
    errors.push(`README.md 当前版本与 daemon.js 不一致: ${readmeVersionMatch ? readmeVersionMatch[1] : '(缺失)'} != ${version || '(未知)'}`);
  }
  if (!readmeBuildIdMatch || readmeBuildIdMatch[1] !== buildId) {
    errors.push(`README.md DAEMON_BUILD_ID 与 daemon.js 不一致: ${readmeBuildIdMatch ? readmeBuildIdMatch[1] : '(缺失)'} != ${buildId || '(缺失)'}`);
  }
  if (commandVersion && commandVersion[1] !== version) {
    errors.push(`README.md 构建示例版本与 daemon.js 不一致: ${commandVersion[1]} != ${version || '(未知)'}`);
  }

  if (options.version && options.version !== version) {
    errors.push(`请求的构建版本与 daemon.js 不一致: ${options.version} != ${version || '(未知)'}`);
  }
  if (options.tag && options.tag !== `v${version}`) {
    errors.push(`Tag 与 daemon.js 不一致: ${options.tag} != v${version || '(未知)'}`);
  }
  return { ok: errors.length === 0, version, buildId, errors };
}

function main(argv = process.argv.slice(2)) {
  const options = { root: path.join(__dirname, '..') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version' && argv[i + 1]) options.version = argv[++i];
    else if (argv[i] === '--tag' && argv[i + 1]) options.tag = argv[++i];
    else if (argv[i] === '--root' && argv[i + 1]) options.root = argv[++i];
    else {
      console.error(`未知参数: ${argv[i]}`);
      return 2;
    }
  }
  let result;
  try {
    result = checkReleaseConfig(options);
  } catch (error) {
    console.error(`版本检查失败: ${error.message}`);
    return 1;
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`版本检查失败: ${error}`);
    return 1;
  }
  console.log(`Release version: ${result.version} (${result.buildId})`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkReleaseConfig, main, VERSION_PATTERN };
