<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { REMIND_TITLES, type ReminderEntry } from './pet/reminders';

const current = ref<ReminderEntry | null>(null);
const busy = ref(false);
const error = ref('');
const preview = computed(() => current.value?.id.startsWith('preview:'));
const body = computed(() => {
  const entry = current.value;
  if (!entry) return '';
  return entry.text || entry.memo || {
    alarm: '时间到了',
    pill: '到服药时间了',
    water: '喝口水，休息一下',
    todo: '看看手头的待办',
  }[entry.kind];
});
let removeListener: UnlistenFn | undefined;
let disposed = false;
let revision = 0;

onMounted(async () => {
  removeListener = await listen<ReminderEntry | null>('reminder-overlay-changed', ({ payload }) => {
    revision++;
    current.value = payload;
    error.value = '';
  });
  if (disposed) return removeListener();
  const before = revision;
  const entry = await invoke<ReminderEntry | null>('get_reminder_overlay').catch(() => null);
  if (!disposed && revision === before) current.value = entry;
});
onBeforeUnmount(() => {
  disposed = true;
  removeListener?.();
});

async function resolve(action: 'complete' | 'dismiss' | 'snooze'): Promise<void> {
  if (!current.value || busy.value) return;
  busy.value = true;
  const id = current.value.id;
  try {
    await invoke('resolve_reminder', { id, action });
  } catch (e) {
    if (current.value?.id === id) error.value = String(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main v-if="current" class="reminder" aria-label="桌宠提醒">
    <div class="heading">
      <strong>{{ preview ? '提醒预览' : REMIND_TITLES[current.kind] }}</strong>
      <span>{{ current.time }}</span>
    </div>
    <p aria-live="polite">{{ body }}</p>
    <div class="actions">
      <button v-if="!preview" class="complete" :disabled="busy" @click="resolve('complete')">{{ current.kind === 'pill' ? '已服用' : '完成' }}</button>
      <button v-if="!preview" :disabled="busy" @click="resolve('snooze')">5 分钟后</button>
      <button :disabled="busy" @click="resolve('dismiss')">关闭</button>
    </div>
    <small v-if="error" role="alert">{{ error }}</small>
  </main>
</template>

<style scoped>
.reminder { box-sizing: border-box; margin: 4px; padding: 11px 12px; display: grid; gap: 7px;
  border-radius: 13px; border: 1px solid var(--border); background: var(--card-float);
  color: var(--text); font: 13px/1.4 var(--font-ui); box-shadow: 0 2px 5px var(--accent-shadow); }
.heading { display: flex; justify-content: space-between; color: var(--text-2); }
p { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { display: flex; gap: 6px; }
button { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--border);
  border-radius: 6px; padding: 4px 8px; cursor: pointer; }
.complete { background: var(--accent); color: var(--accent-ink); }
small { color: var(--danger-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
