'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { pollRendererAccount, createOwnershipMigration } = require('../ownership-migration.js');

// 归属迁移必须等 renderer 真正切到新账号：登录文件写入成功不代表页面里的 SDK
// 已经换了身份，提前迁移会把会话归属交给尚未生效的账号。

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createTimerHarness() {
  const timers = new Map();
  let nextId = 1;
  return {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms, active: true });
      return id;
    },
    clearTimeout: (id) => {
      const timer = timers.get(id);
      if (timer) timer.active = false;
    },
    activeTimers: () => Array.from(timers.values()).filter((timer) => timer.active),
    delays: () => Array.from(timers.values()).filter((timer) => timer.active).map((timer) => timer.ms),
    fire: async () => {
      const entry = Array.from(timers.entries()).find(([, timer]) => timer.active);
      assert.ok(entry, '必须有待触发的重试定时器');
      const [, timer] = entry;
      timer.active = false;
      timer.fn();
      await flush();
    },
  };
}

test('确认账号：每 250ms 轮询一次，确认后立即返回 confirmed', async () => {
  let clock = 0;
  const reads = [];
  const outcome = await pollRendererAccount({
    expectedUid: 'uid-new',
    read: async () => {
      reads.push(clock);
      return clock >= 750 ? 'uid-new' : 'uid-old';
    },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  assert.equal(outcome, 'confirmed');
  assert.deepEqual(reads, [0, 250, 500, 750]);
});

test('确认账号：5 秒未确认返回 timeout，不会无限等待', async () => {
  let clock = 0;
  const reads = [];
  const outcome = await pollRendererAccount({
    expectedUid: 'uid-new',
    read: async () => {
      reads.push(clock);
      return 'uid-old';
    },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  assert.equal(outcome, 'timeout');
  assert.equal(reads[0], 0);
  assert.equal(reads[reads.length - 1], 5000);
  assert.equal(reads.length, 21);
  for (let i = 1; i < reads.length; i += 1) assert.equal(reads[i] - reads[i - 1], 250);
});

test('确认账号：CDP 未连接直接返回 unavailable，不读页面', async () => {
  let read = 0;
  const outcome = await pollRendererAccount({
    expectedUid: 'uid-new',
    isConnected: () => false,
    read: async () => { read += 1; return 'uid-new'; },
  });
  assert.equal(outcome, 'unavailable');
  assert.equal(read, 0);
});

test('确认账号：读取抛错按未确认处理，不向上抛', async () => {
  let clock = 0;
  const outcome = await pollRendererAccount({
    expectedUid: 'uid-new',
    read: async () => { throw new Error('CDP 请求超时'); },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    timeoutMs: 500,
  });
  assert.equal(outcome, 'timeout');
});

test('重试队列：首次未确认按 5s/15s/30s/60s 重试，确认后补迁移并清除状态', async () => {
  const harness = createTimerHarness();
  const migrations = [];
  let confirms = 0;
  const queue = createOwnershipMigration({
    confirm: async () => {
      confirms += 1;
      // 第 1 次切号时未确认，5 秒后的重试才确认。
      return confirms >= 2 ? 'confirmed' : 'timeout';
    },
    migrate: async (uid) => { migrations.push(uid); return { sessions: 3 }; },
    now: () => 1700000000000,
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
  });

  queue.enqueue('uid-new');
  await flush();
  assert.deepEqual(queue.status(), { uid: 'uid-new', startedAt: 1700000000000 });
  assert.deepEqual(harness.delays(), [5000]);
  assert.deepEqual(migrations, []);

  await harness.fire();
  assert.deepEqual(migrations, ['uid-new']);
  assert.equal(queue.status(), null);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(harness.activeTimers().length, 0);
});

test('重试队列：始终未确认时按 5s/15s/30s/60s 依次重试后放弃', async () => {
  const harness = createTimerHarness();
  let confirms = 0;
  const queue = createOwnershipMigration({
    confirm: async () => { confirms += 1; return 'timeout'; },
    migrate: async () => { throw new Error('不应迁移'); },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
  });

  queue.enqueue('uid-new');
  await flush();
  const delays = [];
  for (let i = 0; i < 4; i += 1) {
    delays.push(harness.delays()[0]);
    await harness.fire();
  }
  assert.deepEqual(delays, [5000, 15000, 30000, 60000]);
  assert.equal(confirms, 5);
  // 重试耗尽后不再待处理，但保留最近失败信息供状态接口与重启恢复使用。
  const failed = queue.status();
  assert.equal(failed.uid, 'uid-new');
  assert.equal(failed.failed, true);
  assert.ok(failed.lastError, '必须保留最近一次失败原因');
  assert.equal(queue.pendingCount(), 0);
  assert.equal(harness.activeTimers().length, 0);
});

test('重试队列：进入重试、成功与耗尽都通过 onChange 通知状态', async () => {
  const harness = createTimerHarness();
  const states = [];
  const queue = createOwnershipMigration({
    confirm: async () => 'timeout',
    migrate: async () => { throw new Error('不应迁移'); },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
    onChange: (state) => states.push(state),
  });

  queue.enqueue('uid-new');
  await flush();
  // 入队与进入重试各通知一次，状态里只有待处理的 uid 与开始时间。
  assert.ok(states.length >= 1);
  const startedAt = states[0].startedAt;
  assert.deepEqual(states[0], { uid: 'uid-new', startedAt });
  assert.deepEqual(states[states.length - 1], { uid: 'uid-new', startedAt });

  // 连续触发到重试耗尽：最后一次通知必须带上 failed 与 lastError。
  for (let i = 0; i < 4; i += 1) await harness.fire();
  const last = states[states.length - 1];
  assert.equal(last.failed, true);
  assert.ok(last.lastError);
  assert.equal(queue.pendingCount(), 0);
});

test('重试队列：成功迁移后清除上一次失败信息', async () => {
  const harness = createTimerHarness();
  let confirmable = false;
  const migrations = [];
  const queue = createOwnershipMigration({
    confirm: async () => (confirmable ? 'confirmed' : 'timeout'),
    migrate: async (uid) => { migrations.push(uid); },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
    onChange: () => {},
  });

  queue.enqueue('uid-new');
  await flush();
  for (let i = 0; i < 4; i += 1) await harness.fire();
  assert.equal(queue.status().failed, true);

  confirmable = true;
  await queue.enqueue('uid-new');
  assert.deepEqual(migrations, ['uid-new']);
  assert.equal(queue.status(), null);
});

test('重试队列：迁移抛错也进入重试，成功后才清除', async () => {
  const harness = createTimerHarness();
  let attempts = 0;
  const queue = createOwnershipMigration({
    confirm: async () => 'confirmed',
    migrate: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('数据库忙');
      return { sessions: 1 };
    },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
  });

  queue.enqueue('uid-new');
  await flush();
  assert.equal(attempts, 1);
  assert.equal(queue.status().uid, 'uid-new');
  assert.deepEqual(harness.delays(), [5000]);

  await harness.fire();
  assert.equal(attempts, 2);
  assert.equal(queue.status(), null);
});

test('重试队列：同一 uid 重复入队只迁移一次，避免重复迁移', async () => {
  const harness = createTimerHarness();
  const migrations = [];
  const queue = createOwnershipMigration({
    confirm: async () => 'confirmed',
    migrate: async (uid) => { migrations.push(uid); },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
  });

  await Promise.all([queue.enqueue('uid-new'), queue.enqueue('uid-new')]);
  await flush();
  assert.deepEqual(migrations, ['uid-new']);
  assert.equal(queue.status(), null);
});

test('重试队列：切换到新账号时作废旧账号的待处理项', async () => {
  const harness = createTimerHarness();
  const migrations = [];
  const queue = createOwnershipMigration({
    confirm: async () => 'timeout',
    migrate: async (uid) => { migrations.push(uid); },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
  });

  queue.enqueue('uid-a');
  await flush();
  const staleTimer = harness.activeTimers()[0];
  assert.ok(staleTimer, '旧账号必须有待处理重试');

  queue.enqueue('uid-b');
  await flush();
  assert.equal(staleTimer.active, false, '旧账号的重试必须被清除');
  assert.deepEqual(queue.status() && queue.status().uid, 'uid-b');
  assert.equal(harness.activeTimers().length, 1);

  staleTimer.fn();
  await flush();
  assert.deepEqual(migrations, []);
});

test('daemon 接线：切号走确认队列，/api/status 暴露 pendingOwnershipMigration', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(source, /ownershipMigration\.enqueue\(uid\);/);
  assert.match(source, /status\.pendingOwnershipMigration = ownershipMigration\.status\(\);/);
  assert.match(source, /globalThis\.wb && globalThis\.wb\.account/);
  assert.match(source, /awaitPromise: true, returnByValue: true,/);
});
