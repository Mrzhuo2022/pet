import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeTaskHistory } from '../src/pet/taskHistory.ts';

test('查询历史期间的新任务不会覆盖持久化记录', () => {
  const previous = { taskId: 'old', cwd: 'C:/old', startedAt: 1, status: 'ok', output: '完成' } as const;
  const running = { taskId: 'new', cwd: 'C:/new', startedAt: 2, status: 'running', output: '' } as const;
  const live = { ...running, cwd: '', output: '实时输出' };
  assert.deepEqual(mergeTaskHistory([previous, running], [live]), [
    previous, { ...running, output: '实时输出' },
  ]);
});

test('持久化的终态补齐未收到完成事件的任务', () => {
  const running = { taskId: 'run', cwd: 'C:/work', startedAt: 2, status: 'running', output: '' } as const;
  const done = { ...running, status: 'ok', output: '完成' } as const;
  assert.deepEqual(mergeTaskHistory([done], [running]), [done]);
});
