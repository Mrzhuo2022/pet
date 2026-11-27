/**
 * 提醒系统（闹钟/吃药/喝水/待办）TS 侧类型与归一化。
 * Rust（src-tauri/src/remind.rs）是权威定义与调度方，本文件只做：
 * - 事件 payload / 配置的 TS 类型；
 * - 设置页编辑的宽松归一化（Rust set_reminders 还会再 norm 一遍兜底）。
 * 皮肤包的提醒台词（manifest.remindLines）也在这里定义。
 */

export type RemindKind = 'alarm' | 'pill' | 'water' | 'todo';

export interface RemindEvent {
  kind: RemindKind;
  memo: string;
  time: string;
  slot: string;
  text: string;
}

export interface ReminderEntry extends RemindEvent {
  id: string;
  target: string;
  date: string;
  createdAt: number;
  readyAt: number;
  completedAt: number | null;
  quick: boolean;
}

export interface TodayReminders {
  entries: ReminderEntry[];
  quickTimer: { startedAt: number; deadlineAt: number } | null;
}

export const REMIND_TITLES: Record<RemindKind, string> = {
  alarm: '闹钟',
  pill: '吃药提醒',
  water: '喝水提醒',
  todo: '待办提醒',
};

export function reminderLabel(entry: RemindEvent): string {
  return entry.text || entry.memo || REMIND_TITLES[entry.kind];
}

export function nextScheduledReminders(settings: Reminders, now: Date): { label: string; at: number }[] {
  if (!settings.enabled) return [];
  const next: { label: string; at: number }[] = [];
  const nowMs = now.getTime();
  function upcoming(times: string[], days: number[], label: string): void {
    for (let offset = 0; offset <= 7 && times.length; offset++) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
      if (days.length && !days.includes(day.getDay())) continue;
      const future = times.map((time) => {
        const [hour, minute] = time.split(':').map(Number);
        return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime();
      }).filter((time) => time > nowMs);
      if (future.length) {
        next.push({ label, at: Math.min(...future) });
        break;
      }
    }
  }
  for (const alarm of settings.alarms) {
    if (!alarm.on) continue;
    const label = alarm.memo || '闹钟';
    if (alarm.mode === 'weekly') upcoming([alarm.time], alarm.days, label);
    else if (alarm.startedAt > 0) {
      const at = alarm.startedAt + alarm.afterMin * 60_000;
      if (at > nowMs) next.push({ label, at });
    }
  }
  if (settings.pill.on) upcoming(settings.pill.times, settings.pill.days, settings.pill.memo || '吃药提醒');
  for (const [kind, plan] of [['water', settings.water], ['todo', settings.todo]] as const) {
    if (!plan.on || (kind === 'todo' && !settings.todo.items.some((item) => !item.done))) continue;
    const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const from = toMinutes(plan.from);
    const to = toMinutes(plan.to);
    const span = (to - from + 1440) % 1440;
    const times = Array.from({ length: Math.ceil(span / plan.everyMin) }, (_, index) => {
      const minute = (from + index * plan.everyMin) % 1440;
      return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    });
    upcoming(times, plan.days, REMIND_TITLES[kind]);
  }
  return next.sort((a, b) => a.at - b.at);
}

export const REMIND_KINDS: RemindKind[] = ['alarm', 'pill', 'water', 'todo'];

export interface RemindAlarm {
  id: string;
  on: boolean;
  mode: 'weekly' | 'after';
  /** 0 = 周日 … 6 = 周六；空 = 每天 */
  days: number[];
  /** weekly 模式："HH:MM" */
  time: string;
  /** after 模式：N 分钟后（1–1440） */
  afterMin: number;
  /** after 循环 */
  repeat: boolean;
  /** after 起点（epoch ms） */
  startedAt: number;
  memo: string;
  /** "all" | 桌宠 id */
  target: string;
}

export interface RemindTaken {
  date: string;
  times: string[];
}

export interface RemindPill {
  on: boolean;
  days: number[];
  times: string[];
  memo: string;
  /** 在提醒上选择「已服用」后记录当天打卡 */
  track: boolean;
  taken: RemindTaken | null;
}

export interface RemindWater {
  on: boolean;
  everyMin: number;
  from: string;
  to: string;
  days: number[];
}

export interface RemindTodoItem {
  id: string;
  text: string;
  done: boolean;
  doneAt: number;
}

export interface RemindTodo {
  on: boolean;
  items: RemindTodoItem[];
  everyMin: number;
  from: string;
  to: string;
  days: number[];
}

export interface Reminders {
  enabled: boolean;
  alarms: RemindAlarm[];
  pill: RemindPill;
  water: RemindWater;
  todo: RemindTodo;
}

export interface ReminderSnapshot {
  revision: number;
  reminders: Reminders;
}

function mergeFields<T extends object>(before: T, edited: T, latest: T): T {
  const merged = { ...latest };
  for (const key of Object.keys(edited) as (keyof T)[]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(edited[key])) merged[key] = edited[key];
  }
  return merged;
}

function mergeRows<T extends { id: string }>(before: T[], edited: T[], latest: T[]): T[] {
  const byId = new Map(before.map((row) => [row.id, row]));
  const editedById = new Map(edited.map((row) => [row.id, row]));
  const ids = new Set(latest.map((row) => row.id));
  const merged: T[] = [];
  for (const row of latest) {
    const base = byId.get(row.id);
    const draft = editedById.get(row.id);
    if (!base) merged.push(row);
    else if (draft) merged.push(mergeFields(base, draft, row));
  }
  return [...merged, ...edited.filter((row) => !byId.has(row.id) && !ids.has(row.id))];
}

/** Reapply local edits to a newer server revision while retaining concurrent edits to other fields. */
export function rebaseReminderDraft(before: Reminders, edited: Reminders, latest: Reminders): Reminders {
  return {
    enabled: before.enabled === edited.enabled ? latest.enabled : edited.enabled,
    alarms: mergeRows(before.alarms, edited.alarms, latest.alarms),
    pill: { ...mergeFields(before.pill, edited.pill, latest.pill), taken: latest.pill.taken },
    water: mergeFields(before.water, edited.water, latest.water),
    todo: {
      ...mergeFields(before.todo, edited.todo, latest.todo),
      items: mergeRows(before.todo.items, edited.todo.items, latest.todo.items),
    },
  };
}

export const DEFAULT_REMINDERS: Reminders = {
  enabled: true,
  alarms: [],
  pill: { on: false, days: [], times: [], memo: '', track: true, taken: null },
  water: { on: false, everyMin: 60, from: '09:00', to: '22:00', days: [] },
  todo: { on: false, items: [], everyMin: 60, from: '09:00', to: '22:00', days: [] },
};

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const isHhmm = (v: unknown): v is string => typeof v === 'string' && HHMM_RE.test(v);

const hhmmOr = (v: unknown, dft: string): string => (isHhmm(v) ? v : dft);

const clampNum = (v: unknown, min: number, max: number, dft: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : dft;

const clampText = (v: unknown, max: number): string =>
  typeof v === 'string' ? [...v].slice(0, max).join('') : '';

const daysOr = (v: unknown): number[] => {
  if (!Array.isArray(v)) return [];
  const out = [...new Set(v.filter((d): d is number => typeof d === 'number' && d >= 0 && d <= 6))].sort((a, b) => a - b);
  return out.length === 7 ? [] : out;
};

/** 新条目 id（本地生成即可，Rust norm 兜底补齐） */
export function newRemindId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** 宽松归一化：任何来源（旧版本/手改 JSON）的 reminders 都收敛到合法形态 */
export function normReminders(raw: unknown): Reminders {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Reminders>;
  const alarms = (Array.isArray(r.alarms) ? r.alarms : [])
    .slice(0, 20)
    .map((a): RemindAlarm => {
      const x = (a && typeof a === 'object' ? a : {}) as Partial<RemindAlarm>;
      return {
        id: clampText(x.id, 40) || newRemindId('a'),
        on: x.on !== false,
        mode: x.mode === 'after' ? 'after' : 'weekly',
        days: daysOr(x.days),
        time: hhmmOr(x.time, '09:00'),
        afterMin: clampNum(x.afterMin, 1, 1440, 30),
        repeat: x.repeat === true,
        startedAt: typeof x.startedAt === 'number' && Number.isFinite(x.startedAt) ? x.startedAt : 0,
        memo: clampText(x.memo, 40),
        target: clampText(x.target, 40) || 'all',
      };
    });
  const p = (r.pill && typeof r.pill === 'object' ? r.pill : {}) as Partial<RemindPill>;
  const takenRaw = (p.taken && typeof p.taken === 'object' ? p.taken : null) as Partial<RemindTaken> | null;
  const taken = takenRaw
    ? {
        date: clampText(takenRaw.date, 10),
        times: (Array.isArray(takenRaw.times) ? takenRaw.times : [])
          .filter(isHhmm)
          .slice(0, 8),
      }
    : null;
  const w = (r.water && typeof r.water === 'object' ? r.water : {}) as Partial<RemindWater>;
  const t = (r.todo && typeof r.todo === 'object' ? r.todo : {}) as Partial<RemindTodo>;
  const seenIds = new Set<string>();
  const items = (Array.isArray(t.items) ? t.items : [])
    .slice(0, 50)
    .map((it): RemindTodoItem => {
      const x = (it && typeof it === 'object' ? it : {}) as Partial<RemindTodoItem>;
      let id = clampText(x.id, 40);
      if (!id || seenIds.has(id)) id = newRemindId('t');
      seenIds.add(id);
      return {
        id,
        text: clampText(x.text, 60),
        done: x.done === true,
        doneAt: typeof x.doneAt === 'number' && Number.isFinite(x.doneAt) ? x.doneAt : 0,
      };
    })
    .filter((it) => it.text.length > 0);
  return {
    enabled: r.enabled !== false,
    alarms,
    pill: {
      on: p.on === true,
      days: daysOr(p.days),
      times: [...new Set((Array.isArray(p.times) ? p.times : []).filter(isHhmm))].slice(0, 8),
      memo: clampText(p.memo, 40),
      track: p.track !== false,
      taken,
    },
    water: {
      on: w.on === true,
      everyMin: clampNum(w.everyMin, 10, 720, 60),
      from: hhmmOr(w.from, '09:00'),
      to: hhmmOr(w.to, '22:00'),
      days: daysOr(w.days),
    },
    todo: {
      on: t.on === true,
      items,
      everyMin: clampNum(t.everyMin, 10, 720, 60),
      from: hhmmOr(t.from, '09:00'),
      to: hhmmOr(t.to, '22:00'),
      days: daysOr(t.days),
    },
  };
}

/** 皮肤包提醒台词池：出现时（before）/ 确认后（after），随机抽一条 */
export interface RemindLinePool {
  before?: string[];
  after?: string[];
}

/** 各类提醒的缺省文案（皮肤没有 remindLines 时的兜底） */
export const REMIND_FALLBACK_LINES: Record<RemindKind, { before: string[]; after: string[] }> = {
  alarm: { before: ['到点了！'], after: ['知道啦，这就去～'] },
  pill: { before: ['该吃药药了'], after: ['我吃完啦！'] },
  water: { before: ['喝口水休息一下'], after: ['咕嘟咕嘟～'] },
  todo: { before: ['还有待办没做完哦'], after: ['做完了！'] },
};
