interface TaskHistoryItem {
  taskId: string;
  cwd: string;
  startedAt: number;
  status: 'starting' | 'running' | 'ok' | 'failed' | 'cancelled';
}

export function mergeTaskHistory<T extends TaskHistoryItem>(persisted: T[], live: T[]): T[] {
  const byId = new Map(persisted.map((task) => [task.taskId, task]));
  const localOnly: T[] = [];
  for (const task of live) {
    if (!task.taskId) {
      localOnly.push(task);
      continue;
    }
    const previous = byId.get(task.taskId);
    // 重新查询时也能收口漏接的 done；已收到的更新则覆盖旧的落库快照。
    const value = task.status === 'running' && previous && previous.status !== 'running'
      ? previous
      : { ...task, cwd: task.cwd || previous?.cwd || '' };
    byId.set(task.taskId, value);
  }
  return [...byId.values(), ...localOnly].sort((a, b) => a.startedAt - b.startedAt);
}
