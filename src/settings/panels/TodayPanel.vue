<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { nextScheduledReminders, reminderLabel, type ReminderEntry, type TodayReminders } from '../../pet/reminders';
import { settingsStore } from '../store';
import { toast } from '../toast';

const { reminders, createTodayTodo, setTodoDone, showSettingsSection, quietMode, setQuietMode } = settingsStore;
const now = ref(Date.now());
const data = ref<TodayReminders | null>(null);
const minutes = ref(1);
const timerBusy = ref(false);
const todoDraft = ref('');
const loadError = ref(false);
const pendingId = ref('');
const keepAlarms = ref(quietMode.value.keepAlarms);
let timer = 0;
let unlisten: UnlistenFn | undefined;
let disposed = false;
let lastRequest = 0;

const items = computed(() => data.value?.entries ?? []);
const quickTimer = computed(() => data.value?.quickTimer);
const due = computed(() => items.value.filter((item) => item.completedAt === null && item.readyAt <= now.value));
const snoozed = computed(() => items.value.filter((item) => item.completedAt === null && item.readyAt > now.value)
  .sort((a, b) => a.readyAt - b.readyAt));
const upcoming = computed(() => nextScheduledReminders(reminders.value, new Date(now.value))[0]);
const startOfDay = computed(() => new Date(now.value).setHours(0, 0, 0, 0));
const completed = computed(() => items.value.filter((item) => (item.completedAt ?? 0) >= startOfDay.value)
  .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0)));
const todoItems = computed(() => reminders.value.todo.items.filter((item) => item.text.trim()));
const today = computed(() => new Date(now.value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }));
const remaining = computed(() => {
  const seconds = Math.max(0, Math.ceil(((quickTimer.value?.deadlineAt ?? now.value) - now.value) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
});

function timeLabel(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date(now.value).toDateString()
    ? time
    : `${date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} ${time}`;
}

async function refreshInbox(): Promise<void> {
  const request = ++lastRequest;
  try {
    const snapshot = await invoke<TodayReminders>('get_today_reminders');
    if (!disposed && request === lastRequest) {
      data.value = snapshot;
      loadError.value = false;
    }
  } catch {
    if (!disposed && request === lastRequest) loadError.value = true;
  }
}

onMounted(async () => {
  timer = window.setInterval(() => { now.value = Date.now(); }, 1000);
  unlisten = await listen('reminder-inbox-changed', () => void refreshInbox()).catch(() => undefined);
  if (disposed) {
    unlisten?.();
    return;
  }
  await refreshInbox();
});
onBeforeUnmount(() => {
  disposed = true;
  window.clearInterval(timer);
  unlisten?.();
});

async function resolve(item: ReminderEntry, action: 'complete' | 'snooze' | 'dismiss'): Promise<void> {
  if (pendingId.value) return;
  pendingId.value = item.id;
  try {
    await invoke('resolve_reminder', { id: item.id, action });
    await refreshInbox();
  } catch (e) {
    toast(`提醒操作失败：${e}`, 'error');
  } finally {
    pendingId.value = '';
  }
}

function addTodo(): void {
  if (createTodayTodo(todoDraft.value)) todoDraft.value = '';
}

async function changeTimer(duration: number | null): Promise<void> {
  timerBusy.value = true;
  try {
    await invoke('set_quick_timer', { minutes: duration });
    await refreshInbox();
  } catch (e) {
    toast(`倒计时操作失败：${e}`, 'error');
  } finally {
    timerBusy.value = false;
  }
}
</script>

<template>
  <section class="pane today">
    <header class="pane-head">
      <div class="pane-title"><b>今日</b><span class="desc">{{ today }}</span></div>
      <button class="ghost" @click="showSettingsSection('g-remind')">提醒设置</button>
    </header>
    <div class="next-reminder">
      <div>
        <span class="desc">快速倒计时</span>
        <strong v-if="quickTimer" class="countdown" role="timer" aria-label="倒计时剩余时间">{{ remaining }}</strong>
      </div>
      <button v-if="quickTimer" class="ghost" :disabled="timerBusy" @click="changeTimer(null)">取消倒计时</button>
      <div v-else class="side timer-controls">
        <select v-model.number="minutes" class="txt" aria-label="倒计时时长">
          <option v-for="duration in [1, 5, 15, 25]" :key="duration" :value="duration">{{ duration }} 分钟</option>
        </select>
        <button class="primary" :disabled="timerBusy || !data" @click="changeTimer(minutes)">开始倒计时</button>
      </div>
    </div>
    <section class="today-section">
      <h2>已到期</h2>
      <p v-if="loadError" role="alert">读取提醒失败 <button class="ghost sm" @click="refreshInbox">重试</button></p>
      <p v-else-if="!due.length" class="desc">暂无到期提醒</p>
      <div v-for="item in due" :key="item.id" class="today-row">
        <div class="entry-name">
          <strong>{{ reminderLabel(item) }}</strong><span class="desc">{{ item.time || timeLabel(item.createdAt) }}</span>
        </div>
        <div class="side">
          <button class="ghost sm" :disabled="!!pendingId" @click="resolve(item, 'complete')">{{ item.kind === 'pill' ? '已服用' : '完成' }}</button>
          <button class="ghost sm" :disabled="!!pendingId" @click="resolve(item, 'snooze')">5 分钟后</button>
          <button class="ghost sm" :disabled="!!pendingId" @click="resolve(item, 'dismiss')">关闭</button>
        </div>
      </div>
    </section>
    <div class="next-reminder">
      <div>
        <span class="desc">下一条提醒</span>
        <strong v-if="upcoming">{{ timeLabel(upcoming.at) }} · {{ upcoming.label }}</strong>
        <strong v-else>{{ reminders.enabled ? '暂无安排' : '提醒已暂停' }}</strong>
      </div>
    </div>
    <section class="today-section">
      <div class="today-row">
        <div class="entry-name">
          <strong>勿扰</strong>
          <span class="desc">{{ quietMode.until > now ? `持续到 ${timeLabel(quietMode.until)}` : '暂停桌宠走动、闲聊和音效' }}</span>
        </div>
        <button v-if="quietMode.until > now" class="ghost" @click="setQuietMode(0)">结束勿扰</button>
        <div v-else class="side">
          <label><input v-model="keepAlarms" type="checkbox" /> 保留闹钟</label>
          <button class="ghost" @click="setQuietMode(30, keepAlarms)">开始 30 分钟</button>
        </div>
      </div>
    </section>
    <section v-if="snoozed.length" class="today-section">
      <h2>稍后提醒</h2>
      <div v-for="item in snoozed" :key="item.id" class="today-row">
        <div class="entry-name">
          <strong>{{ reminderLabel(item) }}</strong>
          <span class="desc">{{ timeLabel(item.readyAt) }} 再提醒</span>
        </div>
        <div class="side">
          <button class="ghost sm" :disabled="!!pendingId" @click="resolve(item, 'complete')">{{ item.kind === 'pill' ? '已服用' : '完成' }}</button>
          <button class="ghost sm" :disabled="!!pendingId" @click="resolve(item, 'dismiss')">关闭</button>
        </div>
      </div>
    </section>
    <section class="today-section">
      <h2>待办</h2>
      <form class="today-row" @submit.prevent="addTodo">
        <input v-model="todoDraft" class="txt" aria-label="新待办" maxlength="60" placeholder="添加一条待办…" />
        <button class="ghost" :disabled="!todoDraft.trim()">添加</button>
      </form>
      <label v-for="item in todoItems" :key="item.id" class="todo-row" :class="{ done: item.done }">
        <input type="checkbox" :checked="item.done" @change="setTodoDone(item.id, ($event.target as HTMLInputElement).checked)" />
        {{ item.text }}
      </label>
    </section>
    <details v-if="completed.length" class="today-section">
      <summary>今天完成 · {{ completed.length }}</summary>
      <div v-for="item in completed" :key="item.id" class="today-row">
        <span>{{ reminderLabel(item) }}</span><span class="desc">{{ timeLabel(item.completedAt ?? 0) }}</span>
      </div>
    </details>
  </section>
</template>

<style scoped>
.today { gap: 14px; }
.next-reminder, .today-section { padding: 14px; background: var(--panel); border: 1px solid var(--border-soft); border-radius: 12px; }
.next-reminder, .today-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.next-reminder > div, .entry-name { display: grid; gap: 3px; overflow-wrap: anywhere; }
.next-reminder strong { font-size: 17px; }
.next-reminder > .timer-controls { display: flex; align-items: center; flex-wrap: wrap; }
.next-reminder .countdown { font-size: 25px; font-variant-numeric: tabular-nums; }
.timer-controls select { border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px;
  font: inherit; color: var(--text); background: var(--panel-2); }
.today-section summary { cursor: pointer; font-weight: 600; }
.today-section h2 { margin: 0 0 8px; font-size: 14px; }
.today-section p { margin: 5px 0; }
.today-row, .todo-row { padding: 8px 0; }
.today-row + .today-row { border-top: 1px solid var(--border-soft); }
.today-row .txt { flex: 1; min-width: 120px; border: 1px solid var(--border); border-radius: 8px;
  padding: 7px 10px; background: var(--panel-2); color: var(--text); font: inherit; }
.todo-row { display: flex; gap: 8px; align-items: center; overflow-wrap: anywhere; }
.todo-row.done { color: var(--text-3); text-decoration: line-through; }
</style>
