import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normReminders,
  newRemindId,
  isHhmm,
  DEFAULT_REMINDERS,
  type Reminders,
} from '../src/pet/reminders.ts';

test('normReminders: 缺省回默认形态', () => {
  const r = normReminders(undefined);
  assert.equal(r.enabled, true);
  assert.deepEqual(r.alarms, []);
  assert.equal(r.water.everyMin, 60);
  assert.equal(r.pill.track, true);
  assert.deepEqual(r, DEFAULT_REMINDERS);
});

test('normReminders: 闹钟字段收敛与坏条目清洗', () => {
  const raw = {
    alarms: [
      { id: 'a1', on: false, mode: 'after', afterMin: 9999, memo: 'x'.repeat(99), target: 'pet-2', days: [3, 3, 9, 1], time: 'bad' },
      { id: '', mode: 'weird', time: '07:05' },
      'garbage',
    ],
  } as unknown as Reminders;
  const r = normReminders(raw);
  assert.equal(r.alarms.length, 3);
  assert.equal(r.alarms[0]!.mode, 'after');
  assert.equal(r.alarms[0]!.afterMin, 1440);
  assert.equal(r.alarms[0]!.memo.length, 40);
  assert.deepEqual(r.alarms[0]!.days, [1, 3], '越界星期剔除、去重排序');
  assert.equal(r.alarms[0]!.time, '09:00', 'after 模式非法时间也归默认');
  assert.ok(r.alarms[1]!.id.length > 0, '空 id 自动补');
  assert.equal(r.alarms[1]!.mode, 'weekly');
  assert.equal(r.alarms[1]!.time, '07:05');
});

test('normReminders: 吃药时段去重、打卡记录清洗', () => {
  const raw = {
    pill: {
      on: true,
      times: ['09:00', '9:5', '09:00', '21:30', '25:00'],
      memo: '维C',
      track: false,
      taken: { date: '2026-11-09', times: ['09:00', 'bad', '21:30'] },
    },
  } as unknown as Reminders;
  const r = normReminders(raw);
  assert.deepEqual(r.pill.times, ['09:00', '21:30']);
  assert.equal(r.pill.track, false);
  assert.deepEqual(r.pill.taken!.times, ['09:00', '21:30']);
});

test('normReminders: 待办空文本剔除、id 去重、数量封顶', () => {
  const raw = {
    todo: {
      on: true,
      everyMin: 5,
      items: [
        { id: 't1', text: 'A' },
        { id: 't1', text: 'B' },
        { id: 't2', text: '' },
        { text: 'C' },
      ],
    },
  } as unknown as Reminders;
  const r = normReminders(raw);
  assert.equal(r.todo.everyMin, 10);
  assert.equal(r.todo.items.length, 3, '空文本剔除');
  assert.notEqual(r.todo.items[1]!.id, r.todo.items[0]!.id, 'id 冲突重生成');
});

test('normReminders: 全选 7 天归一为每天（空列表）', () => {
  const raw = { water: { on: true, days: [0, 1, 2, 3, 4, 5, 6] } } as unknown as Reminders;
  assert.deepEqual(normReminders(raw).water.days, []);
});

test('isHhmm 与 newRemindId', () => {
  assert.ok(isHhmm('09:00'));
  assert.ok(isHhmm('23:59'));
  assert.ok(!isHhmm('24:00'));
  assert.ok(!isHhmm('9:00'));
  const a = newRemindId('a');
  const b = newRemindId('a');
  assert.ok(a.startsWith('a') && b.startsWith('a') && a !== b);
});
