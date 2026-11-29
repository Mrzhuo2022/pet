import assert from 'node:assert/strict';
import test from 'node:test';
import { applyProgress, finishTimeline, hydrateTimeline } from '../src/pet/chatTimeline.ts';

test('中途打开会话时，已回放的字不会被重复追加', () => {
  const timeline = hydrateTimeline({
    sessionId: 3,
    messages: [{ id: 5, role: 'user', content: '测试接力' }],
    run: { runId: 4, updates: [{ kind: 'delta', seq: 2, delta: '已经生成' }] },
  });
  applyProgress(timeline, 4, { kind: 'delta', seq: 2, delta: '生成' });
  applyProgress(timeline, 4, { kind: 'delta', seq: 3, delta: '，继续写' });
  assert.equal(timeline.cursor, 3);
  assert.deepEqual(timeline.messages.map((item) => item.content), ['测试接力', '已经生成，继续写']);
  assert.equal(timeline.messages[1].streaming, true);
  finishTimeline(timeline.messages);
  assert.equal(timeline.messages[1].streaming, false);
});

test('接力后工具结果收口到原卡片，停止时保留已生成的信息', () => {
  const timeline = hydrateTimeline({
    sessionId: 3,
    messages: [{ id: 5, role: 'user', content: '测试工具' }],
    run: { runId: 4, updates: [
      { kind: 'delta', seq: 4, delta: '先查一下' },
      { kind: 'toolStart', seq: 5, idx: 0, name: 'list_reminders', args: '{}' },
    ] },
  });
  const card = timeline.messages[2];
  applyProgress(timeline, 4, { kind: 'tool', seq: 6, idx: 0, name: 'list_reminders', args: '{}', result: '没有提醒', ok: true });
  assert.equal(timeline.messages[2], card);
  assert.equal(card.tool?.result, '没有提醒');
  applyProgress(timeline, 4, { kind: 'toolStart', seq: 7, idx: 1, name: 'list_reminders', args: '{}' });
  finishTimeline(timeline.messages);
  assert.equal(timeline.messages[1].content, '先查一下');
  assert.equal(timeline.messages[3].tool?.pending, false);
  assert.equal(timeline.messages[3].tool?.result, '已中断');
});
