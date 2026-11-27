<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

interface TaskResult {
  taskId: string;
  agentName: string;
  status: 'ok' | 'failed' | 'cancelled';
}

const titles = { ok: '任务已完成', failed: '任务失败', cancelled: '任务已取消' };
const current = ref<TaskResult | null>(null);
const error = ref('');
const busy = ref(false);
let unlisten: UnlistenFn | undefined;
let disposed = false;
let revision = 0;

onMounted(async () => {
  unlisten = await listen<TaskResult | null>('task-result-changed', ({ payload }) => {
    revision++;
    current.value = payload;
    error.value = '';
  });
  if (disposed) return unlisten();
  const before = revision;
  const result = await invoke<TaskResult | null>('get_task_notification').catch(() => null);
  if (!disposed && before === revision) current.value = result;
});

onUnmounted(() => {
  disposed = true;
  unlisten?.();
});

async function act(command: 'open_task_result' | 'dismiss_task_notification'): Promise<void> {
  if (!current.value || busy.value) return;
  busy.value = true;
  const taskId = current.value.taskId;
  try {
    await invoke(command, { taskId });
  } catch (e) {
    if (current.value?.taskId === taskId) error.value = String(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main v-if="current" class="notice" aria-label="任务播报" @keydown.esc="act('dismiss_task_notification')">
    <div class="heading" role="status">
      <strong>{{ titles[current.status] }}</strong>
      <span :title="current.agentName">{{ current.agentName }}</span>
    </div>
    <div class="actions">
      <button class="primary" :disabled="busy" @click="act('open_task_result')">查看结果</button>
      <button :disabled="busy" @click="act('dismiss_task_notification')">关闭</button>
    </div>
    <small v-if="error" role="alert">{{ error }}</small>
  </main>
</template>

<style scoped>
.notice {
  box-sizing: border-box;
  margin: 4px;
  padding: 10px 12px;
  display: grid;
  gap: 7px;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--card-float);
  color: var(--text);
  font: 13px/1.45 var(--font-ui);
  box-shadow: 0 2px 5px var(--accent-shadow);
}
.heading, .actions { display: flex; align-items: center; gap: 8px; }
.heading { justify-content: space-between; }
.heading strong { white-space: nowrap; }
.heading span, small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.heading span { color: var(--text-2); }
small { color: var(--danger-ink); }
button {
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
  cursor: pointer;
}
.primary { background: var(--accent); color: var(--accent-ink); }
</style>
