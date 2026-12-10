'use strict';

// 切号后的共享池归属迁移编排。
//
// 登录凭据写入成功后，renderer 里的账号可能还没跟上；此时直接迁移会把会话归属
// 交给一个尚未生效的账号。这里先轮询 wb.account.profile() 确认 uid，确认后再
// 迁移。切号接口不能因此阻塞：确认在后台进行，5 秒未确认就进内存重试队列
// （5s/15s/30s/60s），确认后补迁移，成功后清除，并供 /api/status 展示待处理状态。

const DEFAULT_INTERVAL_MS = 250;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 轮询 renderer 当前账号，返回 confirmed / timeout / unavailable。
 * CDP 未连接时返回 unavailable：调用方跳过校验，保持原来的直接迁移行为。
 */
async function pollRendererAccount(options = {}) {
  const expectedUid = String(options.expectedUid || '').trim();
  const read = options.read;
  const isConnected = typeof options.isConnected === 'function' ? options.isConnected : () => true;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const timeoutMs = Number(options.timeoutMs) >= 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (!expectedUid || typeof read !== 'function') return 'timeout';
  if (!isConnected()) return 'unavailable';
  const deadline = now() + timeoutMs;
  for (;;) {
    let uid = '';
    try { uid = String(await read() || '').trim(); } catch (_) {}
    if (uid === expectedUid) return 'confirmed';
    const remaining = deadline - now();
    if (remaining <= 0) return 'timeout';
    await sleep(Math.min(intervalMs, remaining));
    if (!isConnected()) return 'unavailable';
  }
}

/**
 * 内存重试队列。confirm 返回 confirmed/unavailable 时立即迁移；timeout 或迁移
 * 抛错时按 retryDelaysMs 依次延后重试，成功后清除。同一 uid 只会存在一个待处理
 * 项，切到别的 uid 会取消旧项，避免把归属迁给已经过期的账号。
 */
function createOwnershipMigration(options = {}) {
  const confirm = options.confirm;
  const migrate = options.migrate;
  if (typeof confirm !== 'function' || typeof migrate !== 'function') {
    throw new TypeError('归属迁移缺少确认或迁移实现');
  }
  const log = typeof options.log === 'function' ? options.log : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const delays = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length
    ? options.retryDelaysMs.slice()
    : DEFAULT_RETRY_DELAYS_MS;
  const pending = new Map();
  let lastFailure = null;
  let tail = Promise.resolve();
  const serial = (fn) => {
    const task = tail.then(fn);
    tail = task.catch(() => {});
    return task;
  };

  // 状态变化（入队/取消/完成/进入重试/重试耗尽）时通知外部，便于落盘持久化。
  function notify() {
    if (!onChange) return;
    try { onChange(status()); } catch (_) {}
  }

  function shortUid(uid) {
    return String(uid || '').slice(0, 8);
  }

  // 内部移除不触发通知，避免切号时先写入中间态。
  function drop(uid) {
    const entry = pending.get(uid);
    if (!entry) return false;
    pending.delete(uid);
    if (entry.timer) {
      try { clearTimer(entry.timer); } catch (_) {}
      entry.timer = null;
    }
    return true;
  }

  function cancel(uid) {
    if (!drop(uid)) return false;
    notify();
    return true;
  }

  function finish(entry) {
    drop(entry.uid);
    notify();
  }

  // 只暴露目标 uid 与开始时间；没有待处理项但刚放弃时带上最近失败信息。
  function status() {
    const entry = pending.values().next().value;
    if (entry) return { uid: entry.uid, startedAt: entry.startedAt };
    if (lastFailure) {
      return { uid: lastFailure.uid, startedAt: lastFailure.startedAt, failed: true, lastError: lastFailure.lastError };
    }
    return null;
  }

  function retryLater(entry, reason) {
    if (pending.get(entry.uid) !== entry) return null;
    const delay = delays[entry.attempts];
    entry.attempts += 1;
    if (delay == null) {
      lastFailure = {
        uid: entry.uid,
        startedAt: entry.startedAt,
        lastError: reason || '账号长时间未确认',
      };
      finish(entry);
      log('[shared-pool-switch] 账号未确认，停止补迁移 uid=' + shortUid(entry.uid)
        + (reason ? '：' + reason : ''));
      return null;
    }
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (pending.get(entry.uid) !== entry) return;
      serial(() => attempt(entry));
    }, delay);
    // 重试定时器不能拖住进程退出。
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
    notify();
    return null;
  }

  async function migrateNow(entry) {
    if (pending.get(entry.uid) !== entry) return null;
    try {
      const result = await migrate(entry.uid);
      lastFailure = null;
      finish(entry);
      log('[shared-pool-switch] 账号已确认，会话归属迁移完成 uid=' + shortUid(entry.uid));
      return result;
    } catch (error) {
      const message = error && error.message ? error.message : String(error || '未知错误');
      log('[shared-pool-switch] 会话归属迁移失败: ' + message);
      return retryLater(entry, message);
    }
  }

  async function attempt(entry) {
    if (pending.get(entry.uid) !== entry) return null;
    let outcome = 'timeout';
    try { outcome = await confirm(entry.uid); }
    catch (_) { outcome = 'unavailable'; }
    if (outcome === 'confirmed' || outcome === 'unavailable') return migrateNow(entry);
    return retryLater(entry);
  }

  function enqueue(uidValue) {
    const uid = String(uidValue || '').trim();
    if (!uid) return Promise.resolve(null);
    for (const key of Array.from(pending.keys())) if (key !== uid) drop(key);
    const existing = pending.get(uid);
    if (existing) { notify(); return existing.done; }
    const entry = { uid, startedAt: now(), attempts: 0, timer: null, done: null };
    pending.set(uid, entry);
    entry.done = serial(() => attempt(entry));
    notify();
    return entry.done;
  }

  return {
    enqueue,
    cancel,
    status,
    pendingCount: () => pending.size,
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  pollRendererAccount,
  createOwnershipMigration,
};
