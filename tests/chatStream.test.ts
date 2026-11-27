import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptStreamEvent, type StreamEvent, type StreamScopeSnapshot } from '../src/pet/chatStream.ts';

const idle: StreamScopeSnapshot = { petId: 'pet-1', sessionId: 7, runId: null, awaitingStart: false };
const streaming: StreamScopeSnapshot = { petId: 'pet-1', sessionId: 7, runId: 42, awaitingStart: false };
const delta = (sessionId: number, runId: number | null = 42): StreamEvent => ({
  kind: 'delta',
  petId: 'pet-1',
  sessionId,
  runId,
});

test('chatStream: 其它桌宠的事件一律不送达', () => {
  assert.equal(acceptStreamEvent({ kind: 'start', petId: 'pet-2', sessionId: 7 }, streaming), false);
  assert.equal(acceptStreamEvent({ kind: 'done', petId: 'pet-2', runId: 42 }, streaming), false);
  assert.equal(acceptStreamEvent({ kind: 'error', petId: 'pet-2', runId: null }, idle), false);
});

test('chatStream: delta 必须同时匹配会话与代次（停止后旧流残留被丢弃）', () => {
  assert.equal(acceptStreamEvent(delta(7, 42), streaming), true);
  assert.equal(acceptStreamEvent(delta(8, 42), streaming), false);
  assert.equal(acceptStreamEvent(delta(7, 41), streaming), false);
  assert.equal(acceptStreamEvent(delta(7), idle), false);
});

test('chatStream: 已打开某会话时不接受别的会话的 start', () => {
  assert.equal(acceptStreamEvent({ kind: 'start', petId: 'pet-1', sessionId: 7 }, idle), true);
  assert.equal(acceptStreamEvent({ kind: 'start', petId: 'pet-1', sessionId: 9 }, idle), false);
  // 还没有会话（桌宠窗/输入条）：按桌宠全收
  assert.equal(
    acceptStreamEvent({ kind: 'start', petId: 'pet-1', sessionId: 9 }, { ...idle, sessionId: null }),
    true,
  );
});

test('chatStream: 自己刚发的消息可以接管 Rust 新建的会话', () => {
  // 会话在别处被清空/删除 → 后端自动新建并回传新 id，必须放行，否则界面卡死在「生成中」
  const awaiting: StreamScopeSnapshot = { ...idle, awaitingStart: true };
  assert.equal(acceptStreamEvent({ kind: 'start', petId: 'pet-1', sessionId: 99 }, awaiting), true);
});

test('chatStream: runId 为空的 error（busy/未配置）不拆在途流', () => {
  const busy: StreamEvent = { kind: 'error', petId: 'pet-1', runId: null };
  // 正在流式回复：别的窗口（语音/输入条）发送失败的回执，不能当成当前流的错误
  assert.equal(acceptStreamEvent(busy, streaming), false);
  // 没有在途流：发送前校验失败必须送达视图
  assert.equal(acceptStreamEvent(busy, idle), true);
  // 自己刚发出去、还没等到 start：是自己的失败回执
  assert.equal(acceptStreamEvent(busy, { ...idle, awaitingStart: true }), true);
  // 带代次的错误按代次匹配
  assert.equal(acceptStreamEvent({ kind: 'error', petId: 'pet-1', runId: 42 }, streaming), true);
  assert.equal(acceptStreamEvent({ kind: 'error', petId: 'pet-1', runId: 41 }, streaming), false);
});

test('chatStream: done 丢弃旧代次', () => {
  assert.equal(acceptStreamEvent({ kind: 'done', petId: 'pet-1', runId: 42 }, streaming), true);
  assert.equal(acceptStreamEvent({ kind: 'done', petId: 'pet-1', runId: 41 }, streaming), false);
});
