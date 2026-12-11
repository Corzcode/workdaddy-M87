'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { receiptState, receiptComplete } = require('../automation-runtime.js');

const RECEIPT = { accountUid: 'account-a', conversationId: 'conv-1', userMessageId: 'user-1', requestId: 'req-1', baselineAssistantId: '' };
const doneSnapshot = { conversationId: 'conv-1', userMessageId: 'user-1', requestId: 'req-1', assistantId: 'assistant-1', assistantRequestId: 'req-1', complete: true, busy: false, error: false, cancelled: false };

test('空回执快照是可重试的过渡态，不能当成会话消失', () => {
  assert.equal(receiptState(RECEIPT, null).reason, 'pending');
  assert.equal(receiptComplete(RECEIPT, null), false);
});

test('回复完成才算完成，仍在生成时继续等待', () => {
  assert.equal(receiptComplete(RECEIPT, doneSnapshot), true);
  assert.equal(receiptComplete(RECEIPT, { ...doneSnapshot, complete: false }), false);
  assert.equal(receiptComplete(RECEIPT, { ...doneSnapshot, busy: true }), false);
  assert.equal(receiptComplete(RECEIPT, { ...doneSnapshot, assistantId: '' }), false);
});

test('换了会话、换了请求或回复失败才中断等待', () => {
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, conversationId: 'conv-2' }).reason, 'conversation-changed');
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, userMessageId: 'user-2', requestId: 'req-2', assistantRequestId: 'req-2' }).reason, 'other-request');
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, error: true }).reason, 'failed');
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, cancelled: true }).reason, 'failed');
  assert.throws(() => receiptComplete(RECEIPT, { ...doneSnapshot, conversationId: 'conv-2' }), /目标会话不再可见/);
});
