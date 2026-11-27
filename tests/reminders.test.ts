import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normReminders,
  newRemindId,
  isHhmm,
  DEFAULT_REMINDERS,
  nextScheduledReminders,
  rebaseReminderDraft,
  type Reminders,
} from '../src/pet/reminders.ts';

test('提醒重放保留本地删除和新服务端条目', () => {
  const before = normReminders({ todo: { items: [
    { id: 'remove', text: '删掉这条' },
    { id: 'keep', text: '保留' },
  ] } });
  const edited = structuredClone(before);
  edited.todo.items = edited.todo.items.filter((item) => item.id !== 'remove');
  edited.todo.items[0]!.text = '更新文本';
  const latest = structuredClone(before);
  latest.todo.items[1]!.done = true;
  latest.todo.items[1]!.doneAt = 1;
  latest.todo.items.push({ id: 'agent', text: 'Agent 新建', done: false, doneAt: 0 });
  const merged = rebaseReminderDraft(before, edited, latest);
  assert.deepEqual(merged.todo.items, [
    { id: 'keep', text: '更新文本', done: true, doneAt: 1 },
    { id: 'agent', text: 'Agent 新建', done: false, doneAt: 0 },
  ]);
});

test('后端删除的条目不会因设置页持有旧副本而恢复', () => {
  const before = normReminders({ todo: { items: [{ id: 'gone', text: '旧待办' }] } });
  const edited = structuredClone(before);
  const latest = normReminders(undefined);
  assert.deepEqual(rebaseReminderDraft(before, edited, latest).todo.items, []);
});

test('今日计划跳过已经过去的时段并保留跨午夜的喝水窗口', () => {
  const now = new Date(2026, 10, 26, 23, 30); // 星期四
  const settings = normReminders({
    alarms: [{ id: 'wake', on: true, mode: 'weekly', days: [5], time: '08:00', memo: '起床' }],
    water: { on: true, from: '23:00', to: '02:00', everyMin: 60, days: [5] },
    pill: { on: true, times: ['23:00'], days: [4] },
  });
  assert.deepEqual(nextScheduledReminders(settings, now), [
    { label: '喝水提醒', at: new Date(2026, 10, 27, 0, 0).getTime() },
    { label: '起床', at: new Date(2026, 10, 27, 8, 0).getTime() },
    { label: '吃药提醒', at: new Date(2026, 11, 3, 23, 0).getTime() },
  ]);
  assert.deepEqual(nextScheduledReminders({ ...settings, enabled: false }, now), []);
});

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
