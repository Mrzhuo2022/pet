import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BABBLE_CAP_MS,
  BABBLE_CHAR_MS,
  BABBLE_GAP_MS,
  babbleDurationMs,
  babbleTimeline,
} from '../src/pet/sfx.ts';

// 8 字含一个标点：基础时长 7*75+112=637ms > MIN(600)，不受短句放慢影响
const UNSCALED = '你好，世界你好呀';

test('babbleTimeline: 75ms/字，标点 112ms 换气（打字机与拟声共用）', () => {
  const { cps, starts } = babbleTimeline(UNSCALED);
  assert.deepEqual(cps, ['你', '好', '，', '世', '界', '你', '好', '呀']);
  assert.equal(starts[1], BABBLE_CHAR_MS);
  assert.equal(starts[2], BABBLE_CHAR_MS * 2); // 标点紧跟前字出现
  assert.equal(starts[3], BABBLE_CHAR_MS * 2 + BABBLE_GAP_MS); // 标点后换气再出下一字
});

test('babbleTimeline: 短句放慢到 MIN（打字过程看得见）', () => {
  const { starts } = babbleTimeline('嗯？'); // 基础 187ms，肉眼几乎无打字感
  assert.ok(starts[starts.length - 1] > BABBLE_CHAR_MS * 2, `短句未放慢: ${starts[starts.length - 1]}ms`);
});

test('babbleTimeline: 超长句等比加速到 CAP 内', () => {
  const { starts } = babbleTimeline('字'.repeat(100));
  const total = starts[starts.length - 1] + BABBLE_CHAR_MS;
  assert.ok(total <= BABBLE_CAP_MS + BABBLE_CHAR_MS, `总时长 ${total} 超出截断`);
});

test('babbleDurationMs: 空串 0，普通句 = 打字期', () => {
  assert.equal(babbleDurationMs(''), 0);
  assert.equal(babbleDurationMs('字'.repeat(16)), BABBLE_CHAR_MS * 16);
});
