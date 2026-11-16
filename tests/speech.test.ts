import assert from 'node:assert/strict';
import { test } from 'node:test';
import { babbleTimeline } from '../src/pet/sfx.ts';
import { buildUnits } from '../src/pet/speech.ts';

const chars = new Map<string, [string, number]>([
  ['你', ['ni', 3]],
  ['好', ['hao', 3]],
  ['世', ['shi', 4]],
  ['界', ['jie', 4]],
]);

test('buildUnits: 汉字出音节带调，停顿切短语（短语共享句尾符）', () => {
  const { cps, starts } = babbleTimeline('你好，世界？');
  const ev = buildUnits(cps, starts, chars);
  const units = ev.filter((e) => e.kind === 'unit');
  assert.deepEqual(
    units.map((u) => [(u as { key: string }).key, (u as { pos: number }).pos, (u as { of: number }).of, (u as { end: string }).end]),
    [
      ['ni', 0, 2, '，'],
      ['hao', 1, 2, '，'],
      ['shi', 0, 2, '？'],
      ['jie', 1, 2, '？'],
    ],
  );
  assert.ok(ev.some((e) => e.kind === 'pause' && e.ch === '，'));
  assert.ok(ev.some((e) => e.kind === 'pause' && e.ch === '？'));
});

test('buildUnits: 拉丁字母/数字按字母名近似，无读音汉字跳过', () => {
  const { cps, starts } = babbleTimeline('ok？魑');
  const ev = buildUnits(cps, starts, chars);
  const keys = ev.filter((e) => e.kind === 'unit').map((u) => (u as { key: string }).key);
  assert.deepEqual(keys, ['ou', 'ke']); // '魑' 不在表 → 静默跳过
});
