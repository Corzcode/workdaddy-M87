'use strict';

// httpsGet 只监听 data/end 时，响应断流（ECONNRESET / aborted）会让 Promise
// 永不 settle，响应上的 error 还会升级成未捕获异常并拖垮 daemon。这里从
// daemon.js 抽出真实函数，用可控的假 http 模块验证断流一定 reject 且只收尾一次。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const source = daemon.match(/function httpsGet\(url, timeoutMs\) \{[\s\S]*?\n\}/);
assert.ok(source, 'daemon 必须保留可测试的 httpsGet 实现');

function loadHttpsGet(fakeModule) {
  const sandbox = {
    Buffer,
    DAEMON_VERSION: 'test',
    UPDATE_REQ_TIMEOUT: 1000,
    require: () => fakeModule,
  };
  vm.createContext(sandbox);
  vm.runInContext(source[0] + '\nthis.get = httpsGet;', sandbox);
  return sandbox.get;
}

function createHarness() {
  const request = new PassThrough();
  request.setTimeout = () => {};
  request.destroy = () => {};
  let response = null;
  const fakeModule = {
    get(url, options, callback) {
      response = new PassThrough();
      response.statusCode = 200;
      response.headers = { ok: '1' };
      process.nextTick(() => callback(response));
      return request;
    },
  };
  return { get: loadHttpsGet(fakeModule), request, responseReady: () => new Promise((resolve) => process.nextTick(resolve)), response: () => response };
}

// 防挂起：断流后若 Promise 仍不 settle，测试必须以失败而不是超时结束。
function guard(promise, ms = 1000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('httpsGet 在响应断流后没有 settle')), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

test('httpsGet 正常收到 end 时返回状态与正文', async () => {
  const harness = createHarness();
  const promise = guard(harness.get('https://example.com/release'));
  await harness.responseReady();
  harness.response().end('payload');
  const result = await promise;
  assert.equal(result.status, 200);
  assert.equal(result.body, 'payload');
  assert.equal(result.headers.ok, '1');
});

test('httpsGet 响应 aborted 时 reject 而不是挂起', async () => {
  const harness = createHarness();
  const promise = guard(harness.get('https://example.com/release'));
  await harness.responseReady();
  harness.response().emit('aborted');
  await assert.rejects(promise, /response aborted/);
});

test('httpsGet 响应 error 时 reject，且不会被随后的 end 二次收尾', async () => {
  const harness = createHarness();
  const promise = guard(harness.get('https://example.com/release'));
  await harness.responseReady();
  const boom = new Error('read ECONNRESET');
  let settled = 0;
  let resolved = false;
  const observed = promise.then(
    () => { settled++; resolved = true; },
    () => { settled++; }
  );
  harness.response().emit('error', boom);
  await assert.rejects(promise, /read ECONNRESET/);
  harness.response().emit('aborted');
  harness.response().end('late');
  await observed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, 1, 'Promise 只能 settle 一次');
  assert.equal(resolved, false, '已 reject 的请求不能被迟到的 end 改判成功');
});

test('httpsGet 请求 error 与响应断流同时出现也只 reject 一次', async () => {
  const harness = createHarness();
  const promise = guard(harness.get('https://example.com/release'));
  await harness.responseReady();
  const requestError = new Error('socket hang up');
  let settled = 0;
  const observed = promise.then(() => { settled++; }, () => { settled++; });
  harness.request.emit('error', requestError);
  harness.response().emit('aborted');
  await assert.rejects(promise, /socket hang up/);
  await observed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, 1);
});
