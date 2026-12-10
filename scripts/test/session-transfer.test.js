'use strict';

// 二进制会话导入（application/octet-stream）没有 content-length 时，入口预检
// 管不到 chunked 请求，必须在接收路径按累计字节强制 256MB 上限。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { receiveSessionUpload } = require('../session-transfer.js');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-session-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function metadataFrame(meta) {
  const data = Buffer.from(JSON.stringify(meta), 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(data.length);
  return Buffer.concat([prefix, data]);
}

function fakeRequest(chunks) {
  let destroyed = 0;
  return {
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
    destroy() { destroyed++; },
    get destroyedCount() { return destroyed; },
  };
}

test('chunked 上传按累计字节拦截 256MB 上限并返回可诊断错误', async (t) => {
  const dir = temporaryDir(t);
  const meta = metadataFrame({ password: 'pw' });
  // 上限设为 metadata 之后的一小段，验证累计字节来自后续数据块。
  const req = fakeRequest([meta, Buffer.alloc(60), Buffer.alloc(60)]);
  await assert.rejects(receiveSessionUpload(req, dir, { maxBytes: 64 }), (error) => {
    assert.equal(error.code, 'SESSION_ARCHIVE_TOO_LARGE');
    assert.equal(error.statusCode, 413, 'daemon 入口要按 413 返回，而不是 400');
    assert.match(error.message, /256MB|MB 上限/);
    return true;
  });
  assert.equal(req.destroyedCount, 1, '超限后必须中止上游请求');
  assert.deepEqual(fs.readdirSync(dir), [], '超限不能留下半成品文件');
});

test('metadata 本身就超限时同样中止且不落盘', async (t) => {
  const dir = temporaryDir(t);
  const req = fakeRequest([metadataFrame({ password: 'pw' })]);
  await assert.rejects(receiveSessionUpload(req, dir, { maxBytes: 8 }), { code: 'SESSION_ARCHIVE_TOO_LARGE' });
  assert.equal(req.destroyedCount, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('未超限的 chunked 上传正常落盘', async (t) => {
  const dir = temporaryDir(t);
  const meta = metadataFrame({ password: 'pw', targetUid: 'uid-a' });
  const payload = Buffer.from('archive-bytes');
  const req = fakeRequest([meta, payload]);
  const result = await receiveSessionUpload(req, dir, { maxBytes: 1024 });
  assert.equal(result.password, 'pw');
  assert.equal(result.targetUid, 'uid-a');
  assert.equal(fs.readFileSync(result.file, 'utf8'), 'archive-bytes');
  assert.equal(req.destroyedCount, 0);
});
