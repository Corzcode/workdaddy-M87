#!/usr/bin/env node
/**
 * WorkDaddy Windows watchdog.
 *
 * The loopback lock belongs to the OS and disappears automatically when this
 * process exits. watchdog.pid is only a hint for the native install helper;
 * it is never trusted on its own for process termination.
 */
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { getProfile, profileDataDir } = require('./profiles.js');
const exitIntent = require('./daemon-exit.js');
const { failUpdateAttempt, isUpdateAttemptActive } = require('./update-service.js');

const PROFILE_ID = process.env.WBSWITCH_PROFILE || 'workbuddy-cn';
const PROFILE = getProfile(PROFILE_ID);
const DATA_DIR = process.env.WBSWITCH_DATA_DIR || profileDataDir(PROFILE);
const PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const LOG_FILE = path.join(DATA_DIR, 'watchdog.log');
const DAEMON_FILE = path.join(__dirname, 'daemon.js');
const UPDATE_ATTEMPT_FILE = path.join(DATA_DIR, 'update', 'apply-attempt.json');
// 端口表只有 ui-port.js 一处来源：写死第二份会在新增 profile 时漏配，
// listen 拿到随机端口后就不再是单实例锁，同 profile 可能同时跑两个 watchdog。
const { profileLockPort } = require('./ui-port.js');
const LOCK_PORT = Number(process.env.WBSWITCH_LOCK_PORT) || profileLockPort(PROFILE.id);
if (!LOCK_PORT) {
  console.error(`[watchdog] profile ${PROFILE.id} 没有分配锁端口，拒绝启动以避免多实例。`);
  process.exit(2);
}

let child = null;
let stopping = false;
let restartDelay = 3000;

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch (_) {}
  try { process.stdout.write(line); } catch (_) {}
}

function writePidFile() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = PID_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(temporary, String(process.pid), 'utf8');
  try {
    fs.renameSync(temporary, PID_FILE);
  } catch (_) {
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    fs.renameSync(temporary, PID_FILE);
  }
}

function removePidFile() {
  try {
    if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_FILE);
  } catch (_) {}
}

function updateAttemptProcessAlive(attempt) {
  const pid = Number(attempt && attempt.pid);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !!error && error.code === 'EPERM';
  }
}

function writeUpdateAttemptReceipt(attempt) {
  try {
    fs.mkdirSync(path.dirname(UPDATE_ATTEMPT_FILE), { recursive: true });
    const temporary = UPDATE_ATTEMPT_FILE + '.tmp.' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(attempt) + '\n', 'utf8');
    fs.renameSync(temporary, UPDATE_ATTEMPT_FILE);
  } catch (error) {
    log('更新回执写入失败: ' + error.message);
  }
}

// 更新脚本脱离 daemon 运行后，watchdog 不得抢先用旧文件拉起 daemon。
// 若回执进程已消失或超过统一截止时间，则落成可诊断的手动处理终态。
function reconcileUpdateAttempt() {
  let attempt;
  try {
    attempt = JSON.parse(fs.readFileSync(UPDATE_ATTEMPT_FILE, 'utf8'));
  } catch (_) {
    return false;
  }
  if (!attempt || attempt.status !== 'installing') return false;
  if (isUpdateAttemptActive(attempt, Date.now()) && updateAttemptProcessAlive(attempt)) return true;
  const reason = isUpdateAttemptActive(attempt, Date.now())
    ? '更新脚本进程已消失且没有终态回执'
    : '更新脚本超过统一截止时间且没有终态回执';
  const failed = failUpdateAttempt(attempt, reason, { errorCode: 'no-receipt' });
  writeUpdateAttemptReceipt(failed);
  log('更新尝试需手动处理 attempt=' + failed.attemptId + ' stage=' + failed.stage + ': ' + reason);
  return false;
}

function startDaemon() {
  if (stopping) return;
  const args = ['--experimental-sqlite', DAEMON_FILE];
  log('启动 daemon: ' + process.execPath + ' ' + args.join(' '));
  child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true, env: process.env });
  child.on('error', (error) => log('daemon 启动错误: ' + error.message));
  child.on('exit', (code, signal) => {
    const exitedPid = child && child.pid;
    child = null;
    if (stopping) {
      log('daemon 已退出（watchdog 停止中）');
      return;
    }
    if (reconcileUpdateAttempt()) {
      log('更新尝试正在运行，watchdog 退出以避免旧版 daemon 抢跑');
      removePidFile();
      try { lockServer.close(); } catch (_) {}
      process.exit(0);
      return;
    }
    // 正常退出（客户端已关闭 / 用户点「停止后台服务」/ 已有实例在跑）与崩溃
    // 必须区别对待：以前一律重启，导致用户结束一次进程后 3 秒又冒出来。
    const intent = exitIntent.readIntent(DATA_DIR);
    if (!exitIntent.shouldRestart(intent, exitedPid, Date.now())) {
      log('daemon 已按请求退出 reason=' + intent.reason + '，watchdog 一并停止');
      exitIntent.clearIntent(DATA_DIR);
      removePidFile();
      try { lockServer.close(); } catch (_) {}
      process.exit(0);
      return;
    }
    const delay = restartDelay;
    log('daemon 退出 code=' + code + ' signal=' + signal + '，' + delay + 'ms 后重启');
    setTimeout(startDaemon, delay);
    restartDelay = Math.min(restartDelay * 2, 60000);
  });
  setTimeout(() => { restartDelay = 3000; }, 60000);
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  log('watchdog 收到停止信号，结束 daemon');
  if (child) {
    try { child.kill(); } catch (_) {}
  }
  setTimeout(() => {
    removePidFile();
    try { lockServer.close(); } catch (_) {}
    process.exit(0);
  }, 800);
}

const lockServer = net.createServer();
lockServer.unref();
lockServer.once('error', (error) => {
  if (error && error.code === 'EADDRINUSE') {
    log('当前 profile 的 watchdog 已在运行，本实例退出');
    process.exit(0);
  }
  throw error;
});
lockServer.listen({ host: '127.0.0.1', port: LOCK_PORT, exclusive: true }, () => {
  writePidFile();
  log('watchdog 已获取回环单实例锁 port=' + LOCK_PORT + ' pid=' + process.pid);
  if (reconcileUpdateAttempt()) {
    log('检测到活动更新尝试，watchdog 退出，等待更新脚本启动新版');
    removePidFile();
    try { lockServer.close(); } catch (_) {}
    process.exit(0);
    return;
  }
  startDaemon();
});

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('exit', removePidFile);
