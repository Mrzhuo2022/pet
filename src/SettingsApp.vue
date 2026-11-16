<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
// confirm 必须用插件的异步 API：dialog 插件的 init 脚本把 window.confirm 覆盖成了
// async 函数（返回 Promise，恒为真值），同步 if 判断等于跳过确认直接执行
import { confirm, open, save } from '@tauri-apps/plugin-dialog';
import { openPath, openUrl } from '@tauri-apps/plugin-opener';
import { enable as enableAutoStart, disable as disableAutoStart, isEnabled as isAutoStartEnabled } from '@tauri-apps/plugin-autostart';
// 编辑器异步加载：PIXI+Live2D 只在真正打开编辑器时才拉进设置窗口
const PackEditor = defineAsyncComponent(() => import('./PackEditor.vue'));
import AppToast from './settings/AppToast.vue';
import PackCard from './settings/PackCard.vue';
import PetCard from './settings/PetCard.vue';
import { toast } from './settings/toast';
import { buildSheet, bitmapFromBytes, base64ToBytes, dataUrlToBase64, decodeGifFrames } from './pet/imaging';
import { coverFor, invalidateCover } from './pet/cover';
import { filterSortPacks, loadPackList, loadSettings, type AgentProfile, type AiPreset, type AppSettings, type LlmProfile, type PackEntry, type PackSort, type PetInfo, type UiTheme } from './pet/petpack';
import { normReminders, newRemindId, DEFAULT_REMINDERS, type Reminders, type RemindAlarm, type RemindKind } from './pet/reminders';
import { parseToolLog, toolArgsSummary, toolLabel } from './pet/chatLog';
import { subscribeChatStream } from './pet/chatStream';
import { resolvePersona } from './pet/chatPersona';
import { IcPlus, IcSend, IcTool } from './ui/icons';
import { summarizePack, type PackSummary } from './pet/packSummary';
import type { WalkFreq } from './pet/types';

/**
 * 布局：左栏 = 宠物卡片列表 + 全局入口；右栏 = 选中桌宠的设置 / 全局设置 / 皮肤库 / 关于。
 * 皮肤库的"作用于"上下文锁定到某只桌宠（从它的设置页"更换皮肤"进来），不再有"当前编辑"概念。
 */
type View = 'pet' | 'global' | 'packs' | 'history' | 'about';
const view = ref<View>('pet');

// 无边框窗口的自绘标题栏控制按钮（浏览器预览无后端时降级为 no-op）
const settingsWin = (() => {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
})();
function minimizeWindow(): void {
  void settingsWin?.minimize();
}
function closeWindow(): void {
  void settingsWin?.close();
}

const packs = ref<PackEntry[]>([]);
const thumbs = ref<Record<string, string | null>>({});
const busy = ref(false);
const editing = ref<PackEntry | null>(null);

// ---------- 皮肤页：搜索 / 排序 / 导入进度 / 整窗拖拽 ----------
const packQuery = ref('');
const packSort = ref<PackSort>('name');
const importProgress = ref<{ done: number; total: number; current: string } | null>(null);
const dropActive = ref(false);
const visiblePacks = computed(() => filterSortPacks(packs.value, packQuery.value, packSort.value));
const importPct = computed(() => {
  const p = importProgress.value;
  return p && p.total > 0 ? `${Math.round((p.done / p.total) * 100)}%` : '0%';
});
// 详情面板：展开的包 id + 会话内摘要缓存（'loading' = 抓取中，null = 失败）
const expandedPackId = ref('');
const packDetails = ref<Record<string, PackSummary | 'loading' | null>>({});

// ---------- 多桌宠 ----------
const pets = ref<PetInfo[]>([]);
const selectedId = ref('');
/** 添加桌宠弹窗：打开中 + 选中的皮肤 id（会话内记住上次选择） */
const addOpen = ref(false);
const addPickId = ref('');
const addDlgEl = ref<HTMLDivElement | null>(null);
/** 皮肤库当前作用对象（点皮肤 = 给这只换装） */
const packsTargetId = ref('');
/** 桌宠窗口在线状态（Rust 查询可见窗口集合） */
const onlineIds = ref<Set<string>>(new Set());
const onlineKnown = ref(false);

// 当前桌宠设置表单
const scalePercent = ref(100);
const lockPosition = ref(false);
const alwaysOnTop = ref(true);
const soundEnabled = ref(true);
const bubbleEnabled = ref(true);
const ambientEnabled = ref(true);
const flingEnabled = ref(true);
const gazeEnabled = ref(true);
const typingEnabled = ref(false);
const musicEnabled = ref(false);
const reactSense = ref(5);
/** Alt+Q 全局热键注册失败原因（null = 正常；被其他软件占用时只是该项不可用，不影响启动） */
const hotkeyError = ref<string | null>(null);
// ---------- 提醒系统 ----------
const reminders = ref<Reminders>(structuredClone(DEFAULT_REMINDERS));
// ---------- 应用公告（Rust 每 6h 拉 notice.json；关于页展示，未读标记存 localStorage） ----------
interface AppNotice {
  id: string;
  date: string;
  level: string;
  title: string;
  items: string[];
}
const notice = ref<AppNotice | null>(null);
const noticeUnread = ref(false);

function applyNotice(n: AppNotice | null): void {
  notice.value = n;
  noticeUnread.value = !!n && localStorage.getItem('noticeSeen') !== n.id;
}

function markNoticeSeen(): void {
  if (notice.value) localStorage.setItem('noticeSeen', notice.value.id);
  noticeUnread.value = false;
}
let remindSaveTimer: number | null = null;
const DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

function queueRemindSave(): void {
  if (remindSaveTimer !== null) window.clearTimeout(remindSaveTimer);
  remindSaveTimer = window.setTimeout(() => {
    remindSaveTimer = null;
    void invoke<Reminders>('set_reminders', { reminders: reminders.value })
      .then((r) => {
        reminders.value = normReminders(r);
      })
      .catch(() => toast('提醒保存失败', 'error'));
  }, 600);
}

function addAlarm(): void {
  reminders.value.alarms.push({
    id: newRemindId('a'),
    on: true,
    mode: 'weekly',
    days: [1, 2, 3, 4, 5],
    time: '09:00',
    afterMin: 30,
    repeat: false,
    startedAt: 0,
    memo: '',
    target: 'all',
  });
  queueRemindSave();
}

function removeAlarm(id: string): void {
  reminders.value.alarms = reminders.value.alarms.filter((a) => a.id !== id);
  queueRemindSave();
}

function toggleAlarmDay(a: RemindAlarm, d: number): void {
  a.days = a.days.includes(d) ? a.days.filter((x) => x !== d) : [...a.days, d].sort((x, y) => x - y);
  queueRemindSave();
}

function onAlarmMode(a: RemindAlarm): void {
  if (a.mode === 'after' && a.startedAt <= 0) a.startedAt = 0; // 保存时由 Rust 补当前时刻
  queueRemindSave();
}

function addPillTime(): void {
  const times = reminders.value.pill.times;
  if (times.length >= 8) return;
  times.push(times.length ? times[times.length - 1]! : '09:00');
  queueRemindSave();
}

function addTodo(): void {
  reminders.value.todo.items.push({ id: newRemindId('t'), text: '', done: false, doneAt: 0 });
  queueRemindSave();
}

function onTodoItemChange(): void {
  // 空文本条目由 Rust norm 剔除；这里直接本地清理并保存
  reminders.value.todo.items = reminders.value.todo.items.filter((it) => it.text.trim().length > 0);
  queueRemindSave();
}

function testRemind(kind: RemindKind): void {
  void invoke('remind_test', { kind })
    .then(() => toast(`已向桌宠发送一条${kind === 'alarm' ? '闹钟' : kind === 'pill' ? '吃药' : kind === 'water' ? '喝水' : '待办'}试提醒`))
    .catch(() => toast('试提醒发送失败', 'error'));
}
const chatEnabled = ref(true);
const followEnabled = ref(false);
const groundEnabled = ref(true);
const roamEnabled = ref(true);
const walkFreq = ref<WalkFreq>('normal');
const walkSpeed = ref(55);
/** 本宠 AI 人设：'' = 皮肤自带；否则为 preset id */
const personaPreset = ref('');

// 全局设置（作用于全部桌宠）
const volumePercent = ref(60);
const sfxEnabled = ref(true);
const bubbleSeconds = ref(2.5);
const gravity = ref(3000);
const bouncePercent = ref(45);
const flingMinSpeed = ref(220);
const ambientIntervalSec = ref(60);
const autoStart = ref(false);

// ---------- AI 对话（LLM，OpenAI 兼容 API） ----------
interface LlmPrefsViewTs {
  enabled: boolean;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  historyRounds: number;
  ttsEnabled: boolean;
  ttsBaseUrl: string;
  ttsModel: string;
  ttsVoice: string;
  ttsSpeed: number;
  llmAmbient: boolean;
  toolsEnabled: boolean;
  toolTasksEnabled: boolean;
  asrBaseUrl: string;
  asrModel: string;
  apiKeySet: boolean;
}
interface LlmProviderDef {
  key: string;
  name: string;
  baseUrl: string;
  model: string;
  /** 申请 API key 的页面（空 = 无） */
  signup: string;
}
// 预设只留少数几家：绝大多数服务都是 OpenAI 兼容格式，选「自定义」粘贴地址即可。
// 默认模型对齐 2026-11 各家当前便宜的可用档（联网核实过）。
const LLM_PROVIDERS: LlmProviderDef[] = [
  { key: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', signup: 'https://platform.deepseek.com' },
  { key: 'glm', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3-flash', signup: 'https://bigmodel.cn' },
  { key: 'kimi', name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3', signup: 'https://platform.kimi.com' },
  { key: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', signup: 'https://platform.openai.com/api-keys' },
  { key: 'ollama', name: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', signup: 'https://ollama.com' },
  { key: 'custom', name: '自定义', baseUrl: '', model: '', signup: '' },
];
const llmEnabled = ref(false);
const llmBaseUrl = ref('');
const apiUrlEl = ref<HTMLInputElement | null>(null);
const llmModel = ref('');
const llmTemperature = ref(0.8);
const llmHistoryRounds = ref(16);
const llmApiKeySet = ref(false);
const llmApiKey = ref('');
const ttsEnabled = ref(false);
const ttsModel = ref('tts-1');
const ttsVoice = ref('alloy');
const ttsSpeed = ref(1.0);
const llmToolsEnabled = ref(true);
const llmToolTasksEnabled = ref(true);
const llmAmbient = ref(true);

// ---------- 语音识别引擎（云端 / 本地 SenseVoice 离线） ----------
const asrEngine = ref<'cloud' | 'local'>('cloud');
interface AsrLocalStatusTs {
  installed: boolean;
  downloading: boolean;
  modelBytes: number;
  received: number;
  total: number;
}
const asrLocal = ref<AsrLocalStatusTs>({ installed: false, downloading: false, modelBytes: 0, received: 0, total: 0 });
const asrDownloading = computed(() => asrLocal.value.downloading);
const asrDownloadPct = computed(() => {
  const { received, total } = asrLocal.value;
  if (!total) return '0%';
  return `${Math.min(100, Math.floor((received / total) * 100))}%`;
});

// ---------- 界面主题（system/light/dark，App.vue 统一应用到所有窗口） ----------
const uiTheme = ref<UiTheme>('system');
function setUiThemePref(t: UiTheme): void {
  uiTheme.value = t;
  void invoke('update_global_prefs', { patch: { uiTheme: t } });
}

function setAsrEngine(e: 'cloud' | 'local'): void {
  asrEngine.value = e;
  void invoke('update_global_prefs', { patch: { asrEngine: e } });
}

async function refreshAsrLocal(): Promise<void> {
  try {
    asrLocal.value = await invoke<AsrLocalStatusTs>('asr_local_status');
  } catch {
    /* 浏览器预览 */
  }
}

async function downloadLocalModel(): Promise<void> {
  if (asrDownloading.value) return;
  toast('开始下载本地识别模型（约 239MB）');
  try {
    await invoke('asr_local_download');
    await refreshAsrLocal();
    toast('本地识别模型下载完成，麦克风已切换为离线识别');
  } catch (e) {
    await refreshAsrLocal();
    toast(`下载失败：${e}`, 'error');
  }
}

async function deleteLocalModel(): Promise<void> {
  try {
    await invoke('asr_local_delete');
    await refreshAsrLocal();
    toast('本地识别模型已删除');
  } catch (e) {
    toast(`删除失败：${e}`, 'error');
  }
}
const llmAsrModel = ref('');
const llmAsrBaseUrl = ref('');
const llmTesting = ref(false);
const llmTestMsg = ref('');
const llmTestOk = ref(false);

// ---------- AI 人设预设（自定义 system prompt / 语言） ----------
interface PresetRow {
  id: string;
  name: string;
  prompt: string;
  language: string;
}
const presetRows = ref<PresetRow[]>([]);
const PRESET_LANGS: Array<{ v: string; label: string }> = [
  { v: 'auto', label: '跟随用户' },
  { v: 'zh', label: '中文' },
  { v: 'en', label: 'English' },
  { v: 'ja', label: '日本語' },
];

function fillPresets(presets: AiPreset[]): void {
  presetRows.value = presets.map((p) => ({ id: p.id, name: p.name, prompt: p.prompt, language: p.language }));
}

function addPreset(): void {
  presetRows.value.push({
    id: `preset-${Date.now().toString(36)}`,
    name: '',
    prompt: '',
    language: 'auto',
  });
}

function removePreset(i: number): void {
  presetRows.value.splice(i, 1);
}

// ---------- 对话记录（完整对话链查看，含工具调用） ----------
interface HistSession {
  id: number;
  petId: string;
  title: string;
  updatedAt: number;
}
interface HistMsg {
  id: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  ts: number;
}
interface HistEntry {
  id: number;
  kind: 'user' | 'assistant' | 'sys' | 'tool';
  text: string;
  // idx/pending 只用于流式期间的「调用中」占位卡（历史记录里的卡片没有这两个字段）
  tool?: { name: string; args: string; result: string; idx?: number; pending?: boolean };
  streaming?: boolean;
}
const histPetId = ref('');
const histSessions = ref<HistSession[]>([]);
const histSessionId = ref<number | null>(null);
const histEntries = ref<HistEntry[]>([]);

async function loadHistSessions(): Promise<void> {
  histSessionId.value = null;
  histEntries.value = [];
  if (!histPetId.value) {
    histSessions.value = [];
    return;
  }
  try {
    histSessions.value = await invoke<HistSession[]>('chat_list_sessions', { petId: histPetId.value });
  } catch {
    histSessions.value = [];
  }
}

async function openHistSession(id: number): Promise<void> {
  histSessionId.value = id;
  try {
    const rows = await invoke<HistMsg[]>('chat_load_session', { sessionId: id });
    const out: HistEntry[] = [];
    for (const r of rows) {
      const log = r.role === 'system' ? parseToolLog(r.content) : null;
      if (log) {
        for (const c of log.calls) out.push({ id: -out.length - 1, kind: 'tool', text: '', tool: c });
      } else if (r.role === 'user') {
        out.push({ id: r.id, kind: 'user', text: r.content });
      } else if (r.role === 'assistant') {
        out.push({ id: r.id, kind: 'assistant', text: r.content });
      } else {
        out.push({ id: r.id, kind: 'sys', text: r.content });
      }
    }
    histEntries.value = out;
  } catch {
    histEntries.value = [];
  }
}

async function deleteHistSession(id: number): Promise<void> {
  try {
    await invoke('chat_delete_session', { sessionId: id });
    if (histSessionId.value === id) {
      histSessionId.value = null;
      histEntries.value = [];
    }
    await loadHistSessions();
  } catch (e) {
    toast(`删除失败：${e}`, 'error');
  }
}

async function clearHistAll(): Promise<void> {
  if (!histPetId.value) return;
  const ok = await confirm(`清空「${histPetId.value}」的全部对话记录？此操作不可恢复。`, { title: '清空对话记录' });
  if (!ok) return;
  try {
    await invoke('chat_clear_history', { petId: histPetId.value });
    await loadHistSessions();
    toast('对话记录已清空');
  } catch (e) {
    toast(`清空失败：${e}`, 'error');
  }
}

function openHistoryView(): void {
  view.value = 'history';
  if (!histPetId.value) histPetId.value = pets.value[0]?.id ?? '';
  void loadHistSessions().then(() => {
    // 打开即选中最新会话：进来就能看到完整对话链（不用再点一下）
    const latest = histSessions.value[0];
    if (latest && histSessionId.value === null) void openHistSession(latest.id);
  });
}

function onHistPetChange(): void {
  void loadHistSessions().then(() => {
    const latest = histSessions.value[0];
    if (latest) void openHistSession(latest.id);
  });
}

// pane 激活时挂载 scrollspy（DOM 才存在）：桌宠/全局都有分组导航
watch(view, (v) => {
  if (v === 'global' || v === 'pet') {
    void nextTick(() => setupGroupSpy());
  } else {
    groupObserver?.disconnect();
    activeGroup.value = '';
  }
});

async function stopHistStream(): Promise<void> {
  if (!histPetId.value) return;
  try {
    await invoke('chat_stop', { petId: histPetId.value });
  } catch {
    // 停不掉就算了：chat-done 仍会到来
  }
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------- 对话记录页的聊天能力（既是日志也是对话面） ----------
const histDraft = ref('');
const histStreaming = ref(false);
const histChainEl = ref<HTMLDivElement | null>(null);
/** 设置里加载的干净预设列表（不是编辑中的 presetRows） */
const settingsPresets = ref<AiPreset[]>([]);

function histScrollBottom(): void {
  void nextTick(() => {
    const el = histChainEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

const histPet = () => pets.value.find((p) => p.id === histPetId.value) ?? null;

function histAppendStreaming(delta: string): void {
  const last = histEntries.value[histEntries.value.length - 1];
  if (last && last.kind === 'assistant' && last.streaming) {
    last.text += delta;
  } else {
    histEntries.value.push({ id: -Date.now(), kind: 'assistant', text: delta, streaming: true });
  }
  histScrollBottom();
}

function histFinalizeStreaming(content?: string): void {
  const last = histEntries.value[histEntries.value.length - 1];
  if (last && last.kind === 'assistant' && last.streaming) {
    if (typeof content === 'string') last.text = content;
    last.streaming = false;
  } else if (content) {
    // 工具轮之后没有正在流式的气泡（卡片收口了）时，收尾内容不能丢
    histEntries.value.push({ id: -Date.now(), kind: 'assistant', text: content });
  }
  histStreaming.value = false;
}

async function sendHistMessage(): Promise<void> {
  const text = histDraft.value.trim();
  if (!text || !histPetId.value || histStreaming.value) return;
  histDraft.value = '';
  histEntries.value.push({ id: -Date.now(), kind: 'user', text });
  histEntries.value.push({ id: -Date.now() - 1, kind: 'assistant', text: '', streaming: true });
  histStreaming.value = true;
  histScrollBottom();
  const persona = await resolvePersona(histPet(), settingsPresets.value);
  const nowLocal = new Date().toLocaleString('zh-CN', { hour12: false });
  try {
    await invoke('chat_send', {
      args: { petId: histPetId.value, sessionId: histSessionId.value, text, persona: persona ?? null, nowLocal },
    });
  } catch (e) {
    histFinalizeStreaming();
    histEntries.value.push({ id: -Date.now() - 2, kind: 'sys', text: `发送失败：${e}` });
    histScrollBottom();
  }
}

function newHistConversation(): void {
  histSessionId.value = null;
  histEntries.value = [];
  histDraft.value = '';
}

function onHistKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void sendHistMessage();
  }
}

function registerHistChatListeners(): void {
  // 与 ChatApp 共用 pet/chatStream.ts 的过滤/分派：这一页不再维护第二套消费逻辑，
  // 因此也能拿到 chat-tool-start（调用中卡片）和取消态，与聊天窗表现一致。
  void subscribeChatStream(
    { petId: () => histPetId.value, sessionId: () => histSessionId.value },
    {
      start: (sessionId) => {
        histSessionId.value = sessionId;
        void loadHistSessions();
      },
      delta: (_sessionId, delta) => histAppendStreaming(delta),
      toolStart: (p) => {
        histFinalizeStreaming();
        histEntries.value.push({
          id: -Date.now() - Math.random(),
          kind: 'tool',
          text: '',
          tool: { name: p.name, args: p.args, result: '', idx: p.idx, pending: true },
        });
        histScrollBottom();
      },
      tool: (p) => {
        histFinalizeStreaming();
        // 按 idx 把「调用中」卡片收口；没接住 start（例如中途切页）时退化成新插一张
        const card = histEntries.value.find((m) => m.tool?.pending && m.tool.idx === p.idx);
        if (card?.tool) {
          card.tool.result = p.result;
          card.tool.pending = false;
        } else {
          histEntries.value.push({
            id: -Date.now() - Math.random(),
            kind: 'tool',
            text: '',
            tool: { name: p.name, args: p.args, result: p.result, idx: p.idx },
          });
        }
        histScrollBottom();
      },
      done: (p) => {
        if (p.sessionId !== histSessionId.value) return;
        histFinalizeStreaming(p.content);
        if (p.cancelled) {
          histEntries.value.push({ id: -Date.now() - Math.random(), kind: 'sys', text: '（已停止）' });
        }
        histScrollBottom();
      },
      error: (p) => {
        histFinalizeStreaming();
        histEntries.value.push({
          id: -Date.now() - Math.random(),
          kind: 'sys',
          text: p.message || p.code,
        });
        histScrollBottom();
      },
    },
  );
}

async function savePresets(): Promise<void> {
  try {
    const saved = await invoke<AiPreset[]>('update_ai_presets', { presets: presetRows.value });
    fillPresets(saved);
    toast('人设预设已保存');
  } catch (e) {
    toast(`保存失败：${e}`, 'error');
  }
}
/** 预设高亮按地址反查，不匹配任何预设 = 自定义 */
const llmProviderKey = computed(
  () => LLM_PROVIDERS.find((p) => p.baseUrl !== '' && p.baseUrl === llmBaseUrl.value)?.key ?? 'custom',
);
const currentSignup = computed(
  () => LLM_PROVIDERS.find((p) => p.key === llmProviderKey.value)?.signup ?? '',
);
function openSignup(): void {
  if (currentSignup.value) void openUrl(currentSignup.value);
}

// ---------- 自定义 LLM 连接配置（保存当前地址+模型，一键切换） ----------
interface LlmProfileRow {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
}
const llmProfiles = ref<LlmProfileRow[]>([]);
const newProfileName = ref('');
const profileNameEl = ref<HTMLInputElement | null>(null);

function fillLlmProfiles(profiles: LlmProfileRow[]): void {
  llmProfiles.value = profiles;
}

async function saveCurrentProfile(): Promise<void> {
  const name = newProfileName.value.trim();
  const baseUrl = llmBaseUrl.value.trim();
  if (!name) {
    toast('先给这份配置起个名字');
    profileNameEl.value?.focus();
    return;
  }
  if (!baseUrl) {
    toast('当前没有 API 地址可保存');
    return;
  }
  try {
    const saved = await invoke<LlmProfileRow[]>('update_llm_profiles', {
      profiles: [
        ...llmProfiles.value,
        { id: `lp-${Date.now().toString(36)}`, name, baseUrl, model: llmModel.value.trim() },
      ],
    });
    fillLlmProfiles(saved);
    newProfileName.value = '';
    toast(`配置「${name}」已保存`);
  } catch (e) {
    toast(`保存失败：${e}`, 'error');
  }
}

async function applyProfile(p: LlmProfileRow): Promise<void> {
  llmBaseUrl.value = p.baseUrl;
  llmModel.value = p.model;
  await patchLlm({ baseUrl: p.baseUrl, model: p.model });
  toast(`已切换到「${p.name}」`);
}

async function removeProfile(id: string): Promise<void> {
  try {
    const saved = await invoke<LlmProfileRow[]>('update_llm_profiles', {
      profiles: llmProfiles.value.filter((p) => p.id !== id),
    });
    fillLlmProfiles(saved);
  } catch (e) {
    toast(`删除失败：${e}`, 'error');
  }
}

// ---------- 模型列表自动获取（OpenAI 兼容 GET /models） ----------
const llmModels = ref<string[]>([]);
const llmModelsBusy = ref(false);

async function fetchModels(): Promise<void> {
  if (llmModelsBusy.value) return;
  llmModelsBusy.value = true;
  try {
    // 传当前输入框的地址（可能还没 blur 保存）
    const models = await invoke<string[]>('llm_list_models', { baseUrl: llmBaseUrl.value || null });
    llmModels.value = models;
    if (models.length) {
      toast(`已获取 ${models.length} 个模型，模型输入框可直接下拉选择`);
    } else {
      toast('服务返回了空的模型列表，请手动填写模型名');
    }
  } catch (e) {
    toast(`获取模型列表失败：${e}`, 'error');
  } finally {
    llmModelsBusy.value = false;
  }
}

async function refreshLlm(): Promise<void> {
  try {
    const v = await invoke<LlmPrefsViewTs>('get_llm_prefs');
    llmEnabled.value = v.enabled;
    llmBaseUrl.value = v.baseUrl;
    llmModel.value = v.model;
    llmTemperature.value = v.temperature;
    llmHistoryRounds.value = v.historyRounds;
    llmApiKeySet.value = v.apiKeySet;
    ttsEnabled.value = v.ttsEnabled;
    ttsModel.value = v.ttsModel;
    ttsVoice.value = v.ttsVoice;
    ttsSpeed.value = v.ttsSpeed;
    llmAmbient.value = v.llmAmbient;
    llmToolsEnabled.value = v.toolsEnabled;
    llmToolTasksEnabled.value = v.toolTasksEnabled;
    void refreshAsrLocal();
    llmAsrModel.value = v.asrModel;
    llmAsrBaseUrl.value = v.asrBaseUrl;
  } catch {
    // 浏览器预览无后端：保持默认
  }
}

async function patchLlm(patch: Record<string, unknown>): Promise<void> {
  try {
    const v = await invoke<LlmPrefsViewTs>('update_llm_prefs', { patch });
    llmApiKeySet.value = v.apiKeySet;
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

function onLlmToggle(): void {
  void patchLlm({ enabled: llmEnabled.value });
}

function applyProvider(p: LlmProviderDef): void {
  if (p.key === 'custom') {
    // 自定义：不动已填内容，提示直接填字段（存档走「我的配置」）
    toast('直接在下方填 API 地址与模型；常用的可存到「我的配置」一键切换');
    void nextTick(() => apiUrlEl.value?.focus());
    return;
  }
  llmBaseUrl.value = p.baseUrl;
  llmModel.value = p.model;
  void patchLlm({ baseUrl: p.baseUrl, model: p.model });
}

async function saveApiKey(): Promise<void> {
  const key = llmApiKey.value.trim();
  if (!key && !llmApiKeySet.value) return;
  try {
    llmApiKeySet.value = await invoke<boolean>('set_llm_api_key', { key: key || null });
    llmApiKey.value = '';
    toast(llmApiKeySet.value ? 'API key 已保存' : 'API key 已清除');
  } catch (e) {
    toast(`保存失败：${e}`, 'error');
  }
}

async function clearApiKey(): Promise<void> {
  try {
    llmApiKeySet.value = await invoke<boolean>('set_llm_api_key', { key: null });
    llmApiKey.value = '';
    toast('API key 已清除');
  } catch (e) {
    toast(`清除失败：${e}`, 'error');
  }
}

async function onLlmTest(): Promise<void> {
  if (llmTesting.value) return;
  llmTesting.value = true;
  llmTestMsg.value = '';
  try {
    const r = await invoke<{ ok: boolean; message: string; latencyMs: number }>('llm_test');
    llmTestOk.value = r.ok;
    llmTestMsg.value = r.ok ? `${r.message}（${r.latencyMs}ms）` : r.message;
  } catch (e) {
    llmTestOk.value = false;
    llmTestMsg.value = String(e);
  } finally {
    llmTesting.value = false;
  }
}

const FREQ_TEXT: Record<WalkFreq, string> = {
  quiet: '安静',
  normal: '普通',
  lively: '活泼',
};

/** 步速的定性描述，与数值一起展示 */
const speedLabel = computed(() =>
  walkSpeed.value <= 35 ? '悠闲' : walkSpeed.value <= 75 ? '普通' : '小跑',
);

const selectedPet = computed(
  () => pets.value.find((p) => p.id === selectedId.value) ?? null,
);

const targetPet = computed(
  () => pets.value.find((p) => p.id === packsTargetId.value) ?? pets.value[0] ?? null,
);

const targetPackId = computed(() => {
  const p = targetPet.value;
  return p ? (packOf(p)?.id ?? '') : '';
});

const targetPackName = computed(() => {
  const p = targetPet.value;
  return p ? (packOf(p)?.name ?? '') : '';
});

function packOf(pet: PetInfo): PackEntry | undefined {
  return (
    packs.value.find((p) => p.id === pet.petpack) ??
    (!pet.petpack ? packs.value[0] : undefined)
  );
}

/** 桌宠显示名：自定义名优先，缺省回退「皮肤名 · 序号」 */
function petLabel(pet: PetInfo): string {
  if (pet.displayName) return pet.displayName;
  const name = packOf(pet)?.name ?? '默认皮肤';
  const same = pets.value.filter(
    (p) => !p.displayName && (packOf(p)?.name ?? '默认皮肤') === name,
  );
  return `${name} · ${same.indexOf(pet) + 1}`;
}

function thumbFor(pet: PetInfo): string | null {
  const pack = packOf(pet);
  return pack ? (thumbs.value[pack.id] ?? null) : null;
}

function isOnline(pet: PetInfo): boolean {
  return !onlineKnown.value || onlineIds.value.has(pet.id);
}

/** 查询当前可见的桌宠窗口集合（Rust 侧逐窗口 is_visible） */
async function refreshOnline(): Promise<void> {
  try {
    onlineIds.value = new Set(await invoke<string[]>('pet_visibility'));
    onlineKnown.value = true;
  } catch {
    // Rust 侧不可用（浏览器调试）时保持"都在线"的默认展示
  }
}

const selectedLabel = computed(() =>
  selectedPet.value ? petLabel(selectedPet.value) : '—',
);

// ---------- Agent 协作（阶段 4：通知网关 + 任务派发配置） ----------
const agentNotifyEnabled = ref(false);
const agentPort = ref(7422);
const agentToken = ref('');
interface AgentProfileRow {
  id: string;
  name: string;
  command: string;
  /** 参数按行拆成 args，{prompt} 占位 */
  argsText: string;
}
const agentRows = ref<AgentProfileRow[]>([]);

const mcpUrl = computed(() => `http://127.0.0.1:${agentPort.value}/mcp`);

/** 首选是在 agent 的 MCP 设置界面里填地址+令牌；命令行接入作为备选 */
const mcpAddCommand = computed(
  () =>
    `claude mcp add --transport http pet ${mcpUrl.value} --header "Authorization: Bearer ${agentToken.value}"`,
);

/** Claude Code hooks：任务结束（Stop）/ 需要注意（Notification）确定性播报（这两个事件无需 matcher） */
const claudeHooksJson = computed(() => {
  const notify = (status: string, text: string): string =>
    `curl -s http://127.0.0.1:${agentPort.value}/notify -H "Authorization: Bearer ${agentToken.value}" -H "Content-Type: application/json" -d "{\\"status\\":\\"${status}\\",\\"text\\":\\"${text}\\"}"`;
  return JSON.stringify(
    {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: notify('done', 'Coding agent 任务结束') }] }],
        Notification: [{ hooks: [{ type: 'command', command: notify('info', 'Claude Code 需要你注意') }] }],
      },
    },
    null,
    2,
  );
});

function fillAgentForm(s: Awaited<ReturnType<typeof loadSettings>>): void {
  agentNotifyEnabled.value = s.agentNotify.enabled;
  agentPort.value = s.agentNotify.port;
  agentToken.value = s.agentNotify.token;
  agentRows.value = s.agents.map((a) => ({
    id: a.id,
    name: a.name,
    command: a.command,
    argsText: a.args.join('\n'),
  }));
}

async function patchAgentNotify(patch: Record<string, unknown>): Promise<void> {
  try {
    const v = await invoke<{ notify: { enabled: boolean; port: number; token: string } }>(
      'update_agent_notify',
      { patch },
    );
    agentNotifyEnabled.value = v.notify.enabled;
    agentPort.value = v.notify.port;
    agentToken.value = v.notify.token;
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

function onAgentPortChange(): void {
  const p = Math.round(Number(agentPort.value));
  agentPort.value = Number.isFinite(p) ? Math.min(65535, Math.max(1024, p)) : 7422;
  void patchAgentNotify({ port: agentPort.value });
}

function regenToken(): void {
  void patchAgentNotify({ regenerateToken: true }).then(() => toast('令牌已重新生成（旧令牌立即失效）'));
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}已复制到剪贴板`);
  } catch {
    toast('复制失败：剪贴板不可用', 'error');
  }
}

async function saveAgents(): Promise<void> {
  try {
    const cleaned = await invoke<AgentProfile[]>('update_agents', {
      agents: agentRows.value.map((r) => ({
        id: r.id.trim(),
        name: r.name.trim(),
        command: r.command.trim(),
        args: r.argsText
          .split('\n')
          .map((x) => x.trim())
          .filter(Boolean),
      })),
    });
    agentRows.value = cleaned.map((a) => ({
      id: a.id,
      name: a.name,
      command: a.command,
      argsText: a.args.join('\n'),
    }));
    toast('agent 配置已保存');
  } catch (e) {
    toast(`保存失败：${e}`, 'error');
  }
}

function addAgent(): void {
  agentRows.value.push({
    id: `agent-${Date.now().toString(36)}`,
    name: '',
    command: '',
    argsText: '-p\n{prompt}',
  });
}

function removeAgent(index: number): void {
  agentRows.value.splice(index, 1);
}

/** 把当前桌宠/全局设置回填到表单 */
function syncForm(): void {
  const p = selectedPet.value;
  if (p) {
    scalePercent.value = Math.round((p.scale ?? 1) * 100);
    lockPosition.value = p.lockPosition;
    soundEnabled.value = p.soundEnabled;
    bubbleEnabled.value = p.bubbleEnabled;
    ambientEnabled.value = p.ambientEnabled;
    flingEnabled.value = p.flingEnabled;
    gazeEnabled.value = p.gazeEnabled;
    typingEnabled.value = p.typingEnabled;
    musicEnabled.value = p.musicEnabled;
    followEnabled.value = p.followEnabled;
    groundEnabled.value = p.groundEnabled;
    chatEnabled.value = p.chatEnabled;
    personaPreset.value = p.personaPreset ?? '';
    roamEnabled.value = p.roamEnabled;
    walkFreq.value = p.walkFreq;
    walkSpeed.value = Math.round(p.walkSpeed);
  }
}

function selectPet(id: string): void {
  if (!pets.value.some((p) => p.id === id)) return;
  selectedId.value = id;
  view.value = 'pet';
  syncForm();
}

/** 滑杆已填充段比例：把当前值写入元素 --fill 变量（渐变填充样式用） */
function syncRangeFills(): void {
  for (const el of document.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
    const min = Number(el.min) || 0;
    const max = Number(el.max);
    const pct = max > min ? ((Number(el.value) - min) / (max - min)) * 100 : 0;
    el.style.setProperty('--fill', `${pct}%`);
  }
}

/** 进入皮肤库；target 有值 = 由"更换皮肤"进入，锁定作用对象 */
function openPacks(target?: string): void {
  if (target) packsTargetId.value = target;
  else if (!pets.value.some((p) => p.id === packsTargetId.value)) {
    packsTargetId.value = selectedId.value || pets.value[0]?.id || '';
  }
  view.value = 'packs';
}

async function refreshPets(): Promise<void> {
  let s: AppSettings;
  try {
    s = await loadSettings();
  } catch (e) {
    // 读取失败时保留当前界面状态并明确提示，而不是把桌宠列表刷成"默认配置"（空列表）
    toast(`读取设置失败：${e}`, 'error');
    return;
  }
  pets.value = s.pets;
  reminders.value = s.reminders;
  void invoke<AppNotice | null>('get_notice').then(applyNotice).catch(() => {});
  volumePercent.value = Math.round(s.volume * 100);
  sfxEnabled.value = s.sfxEnabled;
  bubbleSeconds.value = Math.round(s.bubbleMs / 100) / 10;
  gravity.value = Math.round(s.gravity);
  bouncePercent.value = Math.round(s.bounceRestitution * 100);
  flingMinSpeed.value = Math.round(s.flingMinSpeed);
  ambientIntervalSec.value = s.ambientIntervalSec;
  reactSense.value = s.reactSense;
  uiTheme.value = s.uiTheme;
  alwaysOnTop.value = s.alwaysOnTop;
  fillAgentForm(s);
  fillPresets(s.aiPresets);
  settingsPresets.value = s.aiPresets;
  fillLlmProfiles(s.llmProfiles);
  void refreshLlm();
  if (!pets.value.some((p) => p.id === selectedId.value)) {
    selectedId.value = pets.value[0]?.id ?? '';
  }
  if (!pets.value.some((p) => p.id === packsTargetId.value)) {
    packsTargetId.value = selectedId.value || pets.value[0]?.id || '';
  }
  syncForm();
  syncRangeFills();
}

// ---------- 设置窗自身尺寸/位置持久化（resize/move 去抖保存） ----------
let geoSaveTimer: number | null = null;
async function persistWindowGeo(): Promise<void> {
  try {
    const win = getCurrentWindow();
    const [pos, size, sf] = await Promise.all([win.outerPosition(), win.outerSize(), win.scaleFactor()]);
    await invoke('save_settings_window', {
      x: pos.x,
      y: pos.y,
      width: Math.round(size.width / sf),
      height: Math.round(size.height / sf),
    });
  } catch {
    /* 浏览器预览无后端 */
  }
}
function scheduleGeoSave(): void {
  if (geoSaveTimer !== null) window.clearTimeout(geoSaveTimer);
  geoSaveTimer = window.setTimeout(() => {
    geoSaveTimer = null;
    void persistWindowGeo();
  }, 600);
}

// ---------- 设置分组导航（chips 跳转 + scrollspy，桌宠/全局两 pane 共用一套逻辑） ----------
const globalNav = [
  // 顺序 = 实际渲染顺序（flex order 重排）：常用在前，调手感/系统类垫后
  { id: 'g-sound', label: '声音与气泡' },
  { id: 'g-ai', label: 'AI 对话' },
  { id: 'g-remind', label: '提醒' },
  { id: 'g-agent', label: 'Agent 协作' },
  { id: 'g-physics', label: '抛掷物理' },
  { id: 'g-window', label: '窗口与系统' },
];
const petNav = [
  { id: 'p-look', label: '外观' },
  { id: 'p-behave', label: '行为' },
  { id: 'p-inter', label: '互动' },
  { id: 'p-manage', label: '管理' },
];
const activeGroup = ref('');

// ---------- 抽屉（组内可折叠分区）：展开状态记在本机 localStorage，不进设置文件 ----------
const DRAWERS_KEY = 'pet.settings.drawers.v1';
const drawers = reactive<Record<string, boolean>>(readDrawers());

function readDrawers(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(DRAWERS_KEY) ?? '{}') as Record<string, boolean>;
  } catch {
    return {};
  }
}

function drawerOpen(id: string): boolean {
  return drawers[id] === true;
}

function toggleDrawer(id: string): void {
  drawers[id] = !drawers[id];
  try {
    localStorage.setItem(DRAWERS_KEY, JSON.stringify(drawers));
  } catch {
    /* 存不了就算了，仅本次会话生效 */
  }
}
let groupObserver: IntersectionObserver | null = null;

function jumpToGroup(id: string): void {
  const el = document.getElementById(id);
  el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setupGroupSpy(): void {
  groupObserver?.disconnect();
  const navs = view.value === 'global' ? globalNav : petNav;
  const groups = navs.map((g) => document.getElementById(g.id)).filter((e): e is HTMLElement => !!e);
  if (!groups.length) return;
  groupObserver = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) activeGroup.value = en.target.id;
      }
    },
    { rootMargin: '-20% 0px -70% 0px' },
  );
  groups.forEach((g) => groupObserver!.observe(g));
}

onUnmounted(() => {
  groupObserver?.disconnect();
  if (geoSaveTimer !== null) window.clearTimeout(geoSaveTimer);
});

onMounted(async () => {
  await refresh();
  // 默认视图（pet）不经过 watch(view)：挂载后手动挂一次 scrollspy
  void nextTick(() => setupGroupSpy());
  registerHistChatListeners();
  // 设置窗尺寸/位置持久化（去抖保存）
  try {
    const w = getCurrentWindow();
    void w.onResized(() => scheduleGeoSave());
    void w.onMoved(() => scheduleGeoSave());
    // 关窗时立即保存一次（防抖动窗口来不及写）
    void w.onCloseRequested(() => {
      if (geoSaveTimer !== null) window.clearTimeout(geoSaveTimer);
      void persistWindowGeo();
    });
  } catch {
    /* 浏览器预览 */
  }
  // 滑杆拖动时实时更新填充色（委托监听，覆盖视图切换后的所有滑杆）
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && el.type === 'range') syncRangeFills();
  });
  try {
    autoStart.value = await isAutoStartEnabled();
  } catch {
    autoStart.value = false;
  }
  // Alt+Q 若被其他软件占用，注册会在启动时失败；这里取回原因给"语音快捷键"行做提示
  try {
    hotkeyError.value = await invoke<string | null>('voice_hotkey_status');
  } catch {
    hotkeyError.value = null;
  }
  // 右键菜单"复制这只"等外部改动后刷新桌宠列表
  void listen('pets-changed', () => {
    void refreshPets();
    void refreshOnline();
  });
  // 右键菜单"更多设置…"定位到对应桌宠
  try {
    const focus = await invoke<string | null>('take_settings_focus');
    if (focus) selectPet(focus);
  } catch {
    // 旧后端/浏览器调试时忽略
  }
  void listen<string>('focus-pet', (e) => selectPet(e.payload));
  // 自定义 LLM 配置变更（本窗保存后由 Rust 广播；多窗一致）
  void listen<LlmProfile[]>('llm-profiles-changed', (e) => {
    fillLlmProfiles(e.payload);
  });
  // 本地模型下载进度
  void listen<{ received: number; total: number }>('asr-download-progress', (e) => {
    asrLocal.value = {
      ...asrLocal.value,
      downloading: true,
      received: e.payload.received,
      total: e.payload.total,
    };
  });
  // 右键菜单直接改设置时同步当前表单
  void listen<PetInfo>('pet-changed', (e) => {
    const idx = pets.value.findIndex((p) => p.id === e.payload.id);
    if (idx >= 0) pets.value[idx] = e.payload;
    if (e.payload.id === selectedId.value) syncForm();
  });
  // "隐藏这只"后延迟刷新在线状态（等窗口真正 hide）
  void listen<string>('pet-hidden', () => {
    window.setTimeout(() => void refreshOnline(), 400);
  });
  // 在线状态兜底轮询（托盘显示/隐藏全部不发事件）
  window.setInterval(() => void refreshOnline(), 5000);
  void refreshOnline();
  // 导入进度（Rust 逐文件 emit）：顶部细进度条，结束后停留一小会再收起
  let progressSeq = 0;
  void listen<{ done: number; total: number; current: string }>('import-progress', (e) => {
    const seq = ++progressSeq;
    importProgress.value = e.payload;
    if (e.payload.total > 0 && e.payload.done >= e.payload.total) {
      window.setTimeout(() => {
        if (progressSeq === seq) importProgress.value = null;
      }, 600);
    }
  });
  // 整窗拖拽导入（Tauri 原生 drag-drop 事件，文件夹/zip/png/gif 按扩展名分流）
  getCurrentWebview()
    .onDragDropEvent((ev) => {
      const p = ev.payload;
      if (p.type === 'enter') {
        if (p.paths.length) dropActive.value = true;
      } else if (p.type === 'leave') {
        dropActive.value = false;
      } else if (p.type === 'drop') {
        dropActive.value = false;
        void importDropped(p.paths);
      }
    })
    .catch(() => {
      // 浏览器调试环境无原生拖拽事件
    });
});

async function refresh(): Promise<void> {
  try {
    packs.value = await loadPackList();
    // 封面：优先读已落盘文件，缺失的现场渲染生成（并发限流在 cover 模块内）
    await Promise.all(
      packs.value.map(async (p) => {
        thumbs.value[p.id] = await coverFor(p).catch(() => null);
      }),
    );
    await refreshPets();
  } catch (e) {
    toast(`加载皮肤列表失败：${e}`, 'error');
  }
}

// ---------- 桌宠设置 ----------

/** 更新任意一只桌宠（Rust 落盘并广播 pet-changed，由桌宠窗口热应用） */
async function updatePet(id: string, patch: Record<string, unknown>): Promise<PetInfo | null> {
  try {
    const updated = await invoke<PetInfo>('update_pet', { id, patch });
    const idx = pets.value.findIndex((x) => x.id === updated.id);
    if (idx >= 0) pets.value[idx] = updated;
    if (id === selectedId.value) syncForm();
    return updated;
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
    return null;
  }
}

/** 更新当前表单对应的桌宠 */
function updateSelected(patch: Record<string, unknown>): Promise<PetInfo | null> {
  const p = selectedPet.value;
  return p ? updatePet(p.id, patch) : Promise.resolve(null);
}

function onScaleChange(): void {
  void updateSelected({ scale: scalePercent.value / 100 });
  toast(`「${selectedLabel.value}」大小已调整为 ${scalePercent.value}%`);
}

function onLockChange(): void {
  void updateSelected({ lockPosition: lockPosition.value });
  toast(lockPosition.value ? '已锁定位置（无法拖动桌宠）' : '已解锁位置');
}

/** 左栏卡片上的快捷开关 */
function onCardToggle(pet: PetInfo, field: 'lock' | 'sound' | 'bubble'): void {
  const patch =
    field === 'lock'
      ? { lockPosition: !pet.lockPosition }
      : field === 'sound'
        ? { soundEnabled: !pet.soundEnabled }
        : { bubbleEnabled: !pet.bubbleEnabled };
  void updatePet(pet.id, patch);
  if (field === 'lock') {
    toast(patch.lockPosition ? `「${petLabel(pet)}」已锁定位置` : `「${petLabel(pet)}」已解锁位置`);
  }
}

// ---------- 重命名输入框（替代 window.prompt：原生对话框在本应用里不可靠，且样式不统一） ----------
const nameDialog = ref<{ title: string; value: string; resolve: (v: string | null) => void } | null>(null);
const nameInput = ref<HTMLInputElement | null>(null);

/** 弹出输入框；确定返回去空白的文本（可为空串），取消返回 null */
function askName(title: string, initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    nameDialog.value = { title, value: initial, resolve };
    void nextTick(() => nameInput.value?.focus());
  });
}

function settleName(ok: boolean): void {
  const d = nameDialog.value;
  if (!d) return;
  nameDialog.value = null;
  d.resolve(ok ? d.value.trim() : null);
}

/** 给桌宠起名（displayName）；留空恢复默认「皮肤名 · 序号」 */
async function renamePet(pet: PetInfo): Promise<void> {
  const name = await askName(`给「${petLabel(pet)}」起个名字（留空恢复默认）`, pet.displayName ?? '');
  if (name === null) return;
  if ((pet.displayName ?? '') === name) return;
  const updated = await updatePet(pet.id, { displayName: name });
  if (updated) toast(name ? `已改名为「${name}」` : '已恢复默认名称');
}

async function onTopChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { alwaysOnTop: alwaysOnTop.value } });
    toast(alwaysOnTop.value ? '全部桌宠已置顶' : '已取消置顶（可被其他窗口遮挡）');
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

function onRoamChange(): void {
  void updateSelected({ roamEnabled: roamEnabled.value });
}

function onFreqChange(freq: WalkFreq): void {
  if (walkFreq.value === freq || !roamEnabled.value) return;
  walkFreq.value = freq;
  void updateSelected({ walkFreq: freq });
  toast(`走动频率：${FREQ_TEXT[freq]}`);
}

function onWalkSpeedChange(): void {
  void updateSelected({ walkSpeed: walkSpeed.value });
}

function onSoundChange(): void {
  void updateSelected({ soundEnabled: soundEnabled.value });
}

function onBubbleChange(): void {
  void updateSelected({ bubbleEnabled: bubbleEnabled.value });
}

function onAmbientChange(): void {
  void updateSelected({ ambientEnabled: ambientEnabled.value });
  toast(
    ambientEnabled.value
      ? '已开启待机闲聊：空闲时桌宠会自己说说话'
      : '已关闭待机闲聊',
  );
}

function onFlingChange(): void {
  void updateSelected({ flingEnabled: flingEnabled.value });
  toast(flingEnabled.value ? '已开启拖拽抛掷：甩出去会惯性滑行' : '已关闭拖拽抛掷');
}

function onGazeChange(): void {
  void updateSelected({ gazeEnabled: gazeEnabled.value });
}

function onMusicChange(): void {
  void updateSelected({ musicEnabled: musicEnabled.value });
}

function onReactSenseChange(): void {
  void invoke('update_global_prefs', { patch: { reactSense: reactSense.value } }).catch(() => {
    toast('灵敏度保存失败', 'error');
  });
}

let typingPrivacyAcked = false;

async function onTypingChange(): Promise<void> {
  // 首次开启：隐私告知（全局键盘监听，仅计数不记录内容）
  if (typingEnabled.value && !typingPrivacyAcked) {
    const ok = await confirm(
      '打字反应需要安装一个全局键盘监听（系统低级钩子）。\n\n它只会统计「有按键」这一事实，不记录、不保存任何按键内容，也不会联网。\n部分安全软件可能会询问是否允许，请选择允许。',
      { title: '开启打字反应', kind: 'info', okLabel: '开启', cancelLabel: '取消' },
    );
    if (!ok) {
      typingEnabled.value = false;
      return;
    }
    typingPrivacyAcked = true;
  }
  void updateSelected({ typingEnabled: typingEnabled.value });
  void invoke('typing_status').catch(() => {});
}

function onChatEnabledChange(): void {
  void updateSelected({ chatEnabled: chatEnabled.value });
  toast(chatEnabled.value ? '已开启对话：右键桌宠 → 和它聊天' : '已关闭对话');
}

function onFollowChange(): void {
  void updateSelected({ followEnabled: followEnabled.value });
  toast(followEnabled.value ? '已开启跟随鼠标：空闲时会慢慢走到鼠标旁边' : '已关闭跟随鼠标');
}

function onGroundChange(): void {
  void updateSelected({ groundEnabled: groundEnabled.value });
  toast(
    groundEnabled.value
      ? '已开启任务栏模式：桌宠会贴在任务栏上沿活动'
      : '已关闭任务栏模式',
  );
}

async function onResetPosition(): Promise<void> {
  const p = selectedPet.value;
  if (!p) return;
  try {
    await invoke('reset_pet_position', { id: p.id });
    toast('当前桌宠已回到初始位置');
  } catch (e) {
    toast(`重置失败：${e}`, 'error');
  }
}

// ---------- 全局设置 ----------

async function onAutoStartChange() {
  try {
    if (autoStart.value) {
      await enableAutoStart();
      toast('已开启开机自启');
    } else {
      await disableAutoStart();
      toast('已关闭开机自启');
    }
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onVolumeChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { volume: volumePercent.value / 100 } });
    toast(`音量 ${volumePercent.value}%（全部桌宠）`);
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onSfxChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { sfxEnabled: sfxEnabled.value } });
    toast(sfxEnabled.value ? '已开启互动音效（全部桌宠）' : '已关闭互动音效（全部桌宠）');
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onBubbleSecChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { bubbleMs: Math.round(bubbleSeconds.value * 1000) } });
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onAmbientIntervalChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { ambientIntervalSec: ambientIntervalSec.value } });
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onGravityChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { gravity: gravity.value } });
    toast(`重力 ${gravity.value} px/s²（全部桌宠）`);
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onBounceChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', {
      patch: { bounceRestitution: bouncePercent.value / 100 },
    });
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

async function onFlingMinChange(): Promise<void> {
  try {
    await invoke('update_global_prefs', { patch: { flingMinSpeed: flingMinSpeed.value } });
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
  }
}

// ---------- 多宠管理 ----------

/** 皮肤被多少只桌宠使用（添加弹窗的小徽标） */
function packUsage(packId: string): number {
  return pets.value.filter((p) => packOf(p)?.id === packId).length;
}

function openAddDialog(): void {
  if (busy.value || pets.value.length >= 6) return;
  addPickId.value = packs.value.some((p) => p.id === addPickId.value)
    ? addPickId.value
    : (packs.value[0]?.id ?? '');
  addOpen.value = true;
  void nextTick(() => addDlgEl.value?.focus());
}

/** 按弹窗里选中的皮肤创建桌宠；成功后选中新桌宠并关闭弹窗 */
async function confirmAdd(): Promise<void> {
  if (busy.value || !addPickId.value) return;
  busy.value = true;
  try {
    const pet = await invoke<PetInfo>('add_pet', { petpack: addPickId.value });
    addOpen.value = false;
    await refreshPets();
    selectPet(pet.id);
    toast(`已添加「${petLabel(pet)}」，可在下方调整或更换皮肤`);
  } catch (e) {
    toast(`添加失败：${e}`, 'error');
  } finally {
    busy.value = false;
  }
}

/** 从添加弹窗跳去皮肤库导入 */
function gotoPacksFromAdd(): void {
  addOpen.value = false;
  openPacks();
}

async function duplicateSelected(): Promise<void> {
  const p = selectedPet.value;
  if (!p || busy.value) return;
  busy.value = true;
  try {
    const pet = await invoke<PetInfo>('duplicate_pet', { id: p.id });
    await refreshPets();
    selectPet(pet.id);
    toast(`已复制一只桌宠（${petLabel(pet)}）`);
  } catch (e) {
    toast(`复制失败：${e}`, 'error');
  } finally {
    busy.value = false;
  }
}

async function removeSelected(): Promise<void> {
  const p = selectedPet.value;
  if (!p || busy.value) return;
  // busy 在确认前置位：双击不会叠出两个确认框
  busy.value = true;
  try {
    const ok = await confirm(`确定移除「${petLabel(p)}」？`, {
      title: '移除桌宠',
      kind: 'warning',
      okLabel: '移除',
      cancelLabel: '取消',
    });
    if (!ok) return;
    await invoke('remove_pet', { id: p.id });
    await refreshPets();
    void refreshOnline();
    toast('已移除桌宠');
  } catch (e) {
    toast(`移除失败：${e}`, 'error');
  } finally {
    busy.value = false;
  }
}

// ---------- 皮肤管理 ----------

/** 给皮肤库当前作用对象换装 */
async function activate(p: PackEntry) {
  const pet = targetPet.value;
  if (busy.value || !pet || pet.petpack === p.id) return;
  busy.value = true;
  try {
    const updated = await updatePet(pet.id, { petpack: p.id });
    if (updated) toast(`「${petLabel(pet)}」已换上「${p.name}」`);
  } finally {
    busy.value = false;
  }
}

async function importZip() {
  const file = await open({
    multiple: false,
    filters: [{ name: 'Petpack 皮肤包 / Live2D 模型', extensions: ['zip'] }],
  });
  if (!file) return;
  busy.value = true;
  try {
    await importOne(() => invoke<{ id: string; name: string }>('import_petpack', { path: file }));
  } finally {
    busy.value = false;
  }
}

async function importFolder() {
  const dir = await open({ multiple: false, directory: true });
  if (!dir) return;
  busy.value = true;
  try {
    await importOne(() =>
      invoke<{ id: string; name: string }>('import_model_folder', { path: dir }),
    );
  } finally {
    busy.value = false;
  }
}

/** 跑一次导入命令：成功后刷新列表并提示，失败弹错误 toast */
async function importOne(run: () => Promise<{ id: string; name: string }>): Promise<void> {
  try {
    const info = await run();
    await refresh();
    toast(`已导入「${info.name}」，点击列表启用`);
  } catch (e) {
    toast(`导入失败：${e}`, 'error');
  }
}

/** 整窗拖拽导入：按扩展名分流（文件夹 / zip / png / gif），逐个处理 */
async function importDropped(paths: string[]): Promise<void> {
  if (busy.value || !paths.length) return;
  const dirs: string[] = [];
  const zips: string[] = [];
  const pngs: string[] = [];
  const gifs: string[] = [];
  for (const p of paths) {
    const lower = p.toLowerCase();
    if (lower.endsWith('.zip')) zips.push(p);
    else if (lower.endsWith('.png')) pngs.push(p);
    else if (lower.endsWith('.gif')) gifs.push(p);
    else dirs.push(p); // 文件夹（无扩展名）→ 交由模型文件夹导入校验
  }
  if (!dirs.length && !zips.length && !pngs.length && !gifs.length) return;
  busy.value = true;
  try {
    for (const p of dirs) {
      await importOne(() => invoke<{ id: string; name: string }>('import_model_folder', { path: p }));
    }
    for (const p of zips) {
      await importOne(() => invoke<{ id: string; name: string }>('import_petpack', { path: p }));
    }
    if (pngs.length) await importFramesFromPaths(pngs);
    for (const p of gifs) await importFramesFromPaths([p], true);
  } finally {
    busy.value = false;
  }
}

async function editManifest(p: PackEntry) {
  if (!p.dirPath) return;
  try {
    // Windows 下正斜杠路径 openPath 也能处理
    await openPath(`${p.dirPath.replace(/\\/g, '/')}/petpack.json`);
  } catch (e) {
    toast(`打开失败：${e}`, 'error');
  }
}

async function reloadPack(p: PackEntry) {
  if (busy.value) return;
  busy.value = true;
  try {
    await emit('petpack-changed', { id: p.id });
    toast(`已重新加载「${p.name}」`);
  } finally {
    busy.value = false;
  }
}

function onEditorSaved(): void {
  const p = editing.value;
  editing.value = null;
  if (!p) return;
  delete packDetails.value[p.id]; // 详情缓存失效，重开面板重抓
  void (async () => {
    await emit('petpack-changed', { id: p.id });
    await refresh();
    toast(`「${p.name}」已保存并热重载`);
  })();
}

async function remove(p: PackEntry) {
  if (p.source !== 'user' || busy.value) return;
  busy.value = true;
  try {
    const ok = await confirm(`确定删除皮肤包「${p.name}」？`, {
      title: '删除皮肤包',
      kind: 'warning',
      okLabel: '删除',
      cancelLabel: '取消',
    });
    if (!ok) return;
    await invoke('delete_petpack', { id: p.id });
    invalidateCover(p.id);
    delete packDetails.value[p.id];
    if (expandedPackId.value === p.id) expandedPackId.value = '';
    await refresh();
    toast(`已删除「${p.name}」`);
  } catch (e) {
    toast(`删除失败：${e}`, 'error');
  } finally {
    busy.value = false;
  }
}

/** 重命名皮肤包：改写 petpack.json 的 name，列表与桌宠标签随之同步 */
async function renamePack(p: PackEntry): Promise<void> {
  const name = await askName('新的皮肤名称', p.name);
  if (name === null) return;
  if (!name || name === p.name) return;
  try {
    await invoke('rename_petpack', { id: p.id, name });
    await refresh();
    toast(`已重命名为「${name}」`);
  } catch (e) {
    toast(`重命名失败：${e}`, 'error');
  }
}

/** 在资源管理器中打开皮肤包目录 */
async function openPackFolder(p: PackEntry): Promise<void> {
  if (!p.dirPath) return;
  try {
    // Windows 下正斜杠路径 openPath 也能处理
    await openPath(p.dirPath.replace(/\\/g, '/'));
  } catch (e) {
    toast(`打开失败：${e}`, 'error');
  }
}

/** 展开/收起皮肤包详情（摘要按会话缓存；编辑器保存后由 onEditorSaved 失效） */
async function toggleDetails(p: PackEntry): Promise<void> {
  if (expandedPackId.value === p.id) {
    expandedPackId.value = '';
    return;
  }
  expandedPackId.value = p.id;
  const cached = packDetails.value[p.id];
  if (cached && cached !== 'loading') return;
  packDetails.value[p.id] = 'loading';
  packDetails.value[p.id] = await summarizePack(p).catch(() => null);
}

async function exportPack(p: PackEntry) {
  if (p.source !== 'user' || busy.value) return;
  const dest = await save({
    defaultPath: `${p.id}.zip`,
    filters: [{ name: 'Petpack 皮肤包', extensions: ['zip'] }],
  });
  if (!dest) return;
  busy.value = true;
  try {
    await invoke('export_petpack', { id: p.id, dest });
    toast(`已导出到 ${dest}`);
  } catch (e) {
    toast(`导出失败：${e}`, 'error');
  } finally {
    busy.value = false;
  }
}

/** 由图片帧创建精灵图皮肤包（前端拼 sheet，Rust 落盘） */
async function createFromFrames(name: string, frames: ImageBitmap[]): Promise<void> {
  const sheet = buildSheet(frames);
  const frameIdx = Array.from({ length: sheet.frames }, (_, i) => i);
  const manifest = {
    name,
    version: '1.0.0',
    engine: 'sprite',
    sprite: { sheet: 'sheet.png', frameW: sheet.frameW, frameH: sheet.frameH, cols: sheet.cols },
    animations: {
      idle: { frames: frameIdx, fps: sheet.frames > 1 ? 6 : 1, loop: true },
    },
    interactions: { clickTexts: ['戳我干嘛？', '(·ω·)'] },
    generated: true,
  };
  await invoke<{ id: string; name: string }>('create_sprite_pack', {
    name,
    sheetBase64: dataUrlToBase64(sheet.dataUrl),
    frameW: sheet.frameW,
    frameH: sheet.frameH,
    cols: sheet.cols,
    manifest: JSON.stringify(manifest),
  });
}

/** 从文件路径导入图片帧（png 多张 = 动画、单张 = 静态）或 GIF（自动抽帧） */
async function importFramesFromPaths(list: string[], gif = false): Promise<void> {
  if (!list.length) return;
  try {
    const frames: ImageBitmap[] = [];
    for (const f of list) {
      const b64 = await invoke<string>('read_file_base64', { path: f });
      const bytes = base64ToBytes(b64);
      if (gif) frames.push(...(await decodeGifFrames(bytes)));
      else frames.push(await bitmapFromBytes(bytes, 'image/png'));
    }
    const stem = list[0]!.replace(/\\/g, '/').split('/').pop()!.replace(/\.(png|gif)$/i, '');
    await createFromFrames(stem + (list.length > 1 ? ` ×${list.length}` : ''), frames);
    await refresh();
    toast(`已导入「${stem}」，点击列表启用`);
  } catch (e) {
    toast(`导入失败：${e}`, 'error');
  }
}

async function importImages(): Promise<void> {
  const files = await open({
    multiple: true,
    filters: [{ name: 'PNG 图片', extensions: ['png'] }],
  });
  if (!files) return;
  const list = Array.isArray(files) ? files : [files];
  if (list.length > 64) {
    toast('最多 64 帧', 'error');
    return;
  }
  busy.value = true;
  try {
    await importFramesFromPaths(list);
  } finally {
    busy.value = false;
  }
}

async function importGif(): Promise<void> {
  const file = await open({
    multiple: false,
    filters: [{ name: 'GIF 动图', extensions: ['gif'] }],
  });
  if (!file) return;
  busy.value = true;
  try {
    await importFramesFromPaths([file], true);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="settings">
    <!-- 导入进度条（Rust 逐文件 emit 的 import-progress 事件） -->
    <div v-if="importProgress" class="import-progress" :title="importProgress.current">
      <div class="import-fill" :style="{ width: importPct }"></div>
    </div>

    <!-- 整窗拖拽导入遮罩（原生 drag-drop，不拦截落点） -->
    <div v-if="dropActive" class="drop-mask">
      <div class="drop-hint">松开鼠标导入皮肤（文件夹 / zip / PNG / GIF）</div>
    </div>

    <!-- 自绘标题栏（窗口无边框）：拖拽区 + 最小化/关闭 -->
    <div class="titlebar" data-tauri-drag-region>
      <span class="tb-title" data-tauri-drag-region>
        <!-- 粉色像素史莱姆小图标（与内置皮肤同款造型） -->
        <svg class="tb-slime" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            d="M12 4c5 0 8 4.2 8 9.5 0 2.5-1.6 4.5-4 4.5H8c-2.4 0-4-2-4-4.5C4 8.2 7 4 12 4Z"
            fill="#f08ab4"
            stroke="#b24a7a"
            stroke-width="1.6"
            stroke-linejoin="round"
          />
          <path
            d="M8.2 8.8c.6-1.5 1.7-2.5 3-2.9"
            fill="none"
            stroke="#ffd9ea"
            stroke-width="1.6"
            stroke-linecap="round"
          />
          <rect x="9" y="12" width="1.9" height="3.1" rx="0.95" fill="#2c2030" />
          <rect x="13.1" y="12" width="1.9" height="3.1" rx="0.95" fill="#2c2030" />
          <path
            d="M10.8 16.6c.4.5.8.7 1.2.7s.8-.2 1.2-.7"
            fill="none"
            stroke="#2c2030"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        </svg>
        Pet 桌宠 · 设置
      </span>
      <div class="tb-actions">
        <button class="tb-btn" title="最小化" @click="minimizeWindow">
          <svg viewBox="0 0 12 12" width="12" height="12">
            <path d="M2 6h8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>
        <button class="tb-btn close" title="关闭" @click="closeWindow">
          <svg viewBox="0 0 12 12" width="12" height="12">
            <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>
      </div>
    </div>

    <div class="body">
    <!-- 左栏：桌宠卡片 + 全局入口 -->
    <aside class="sidebar">
      <div class="side-head">
        <span class="side-title">桌宠</span>
        <span class="side-count">{{ pets.length }}/6</span>
      </div>
      <div class="pet-list">
        <PetCard
          v-for="p in pets"
          :key="p.id"
          :label="petLabel(p)"
          :pack-name="packOf(p)?.name ?? '默认皮肤'"
          :thumb="thumbFor(p)"
          :selected="p.id === selectedId && view === 'pet'"
          :online="isOnline(p)"
          :lock-position="p.lockPosition"
          :sound-enabled="p.soundEnabled"
          :bubble-enabled="p.bubbleEnabled"
          @select="selectPet(p.id)"
          @rename="renamePet(p)"
          @toggle="(f) => onCardToggle(p, f)"
        />
      </div>
      <div class="side-foot">
        <button
          class="primary add"
          :disabled="busy || pets.length >= 6"
          :title="pets.length >= 6 ? '最多同时显示 6 只桌宠' : '选一个皮肤添加'"
          @click="openAddDialog"
        >
          ＋ 添加桌宠
        </button>
        <button :class="{ 'nav-item': true, on: view === 'global' }" @click="view = 'global'">
          全局设置
        </button>
        <button :class="{ 'nav-item': true, on: view === 'packs' }" @click="openPacks()">
          皮肤库
        </button>
        <button :class="{ 'nav-item': true, on: view === 'history' }" @click="openHistoryView">
          对话记录
        </button>
        <button :class="{ 'nav-item': true, on: view === 'about' }" @click="view = 'about'">
          关于
        </button>
      </div>
    </aside>

    <!-- 右栏内容 -->
    <main class="content">
      <!-- 桌宠设置 -->
      <section v-if="view === 'pet' && selectedPet" class="pane">
        <div class="pane-head">
          <div class="pane-title">
            <b>{{ selectedLabel }}</b>
            <span class="desc">这里的设置只作用于这只桌宠</span>
          </div>
          <button class="primary" @click="openPacks(selectedPet.id)">更换皮肤</button>
        </div>
        <!-- 分组导航：与全局设置同款（sticky + scrollspy），不用滚着找设置 -->
        <div class="group-nav">
          <button
            v-for="g in petNav"
            :key="g.id"
            :class="{ on: activeGroup === g.id }"
            @click="jumpToGroup(g.id)"
          >
            {{ g.label }}
          </button>
        </div>

        <div class="groups">
          <div class="group" id="p-look">
            <h3 class="group-title">外观</h3>
            <div class="row">
              <div class="row-main">
                <b>桌宠大小</b>
                <span class="desc">缩放（20%–200%），立即生效并自动记忆</span>
              </div>
              <div class="side">
                <input
                  v-model.number="scalePercent"
                  type="range"
                  min="20"
                  max="200"
                  step="5"
                  @change="onScaleChange"
                />
                <span class="pct">{{ scalePercent }}%</span>
              </div>
            </div>
          </div>

          <div class="group" id="p-behave">
            <h3 class="group-title">行为</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>自动走动</b>
                <span class="desc">空闲一段时间后在桌面上散步，点击或拖动会立即打断</span>
              </div>
              <input v-model="roamEnabled" type="checkbox" @change="onRoamChange" />
            </label>
            <div :class="{ row: true, sub: true, off: !roamEnabled }">
              <div class="row-main">
                <b>走动频率</b>
                <span class="desc">安静很少起身，活泼会经常起来溜达</span>
              </div>
              <div class="seg">
                <button
                  v-for="f in (['quiet', 'normal', 'lively'] as WalkFreq[])"
                  :key="f"
                  :class="{ on: walkFreq === f }"
                  :disabled="!roamEnabled"
                  @click="onFreqChange(f)"
                >
                  {{ FREQ_TEXT[f] }}
                </button>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !roamEnabled }">
              <div class="row-main">
                <b>走动速度</b>
                <span class="desc">散步的步速，速度拉满会变成小跑</span>
              </div>
              <div class="side">
                <input
                  v-model.number="walkSpeed"
                  type="range"
                  min="20"
                  max="120"
                  step="5"
                  :disabled="!roamEnabled"
                  @change="onWalkSpeedChange"
                />
                <span class="pct wide">{{ walkSpeed }} px/s · {{ speedLabel }}</span>
              </div>
            </div>
            <label class="row clickable">
              <div class="row-main">
                <b>锁定位置</b>
                <span class="desc">开启后桌宠既不能被拖动，也不会自动走动</span>
              </div>
              <input v-model="lockPosition" type="checkbox" @change="onLockChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>拖拽抛掷</b>
                <span class="desc">甩出去会带惯性滑行一段，撞到屏幕边缘轻轻反弹</span>
              </div>
              <input v-model="flingEnabled" type="checkbox" @change="onFlingChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>跟随鼠标</b>
                <span class="desc">空闲时慢慢走到鼠标旁边，鼠标移动会实时改变路径（点击、拖拽、抛掷时让开；任务栏模式下沿地面水平走向鼠标）</span>
              </div>
              <input v-model="followEnabled" type="checkbox" @change="onFollowChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>任务栏模式</b>
                <span class="desc">桌宠贴着任务栏上沿活动：拖拽松手、抛掷停下后落到任务栏，走动和跟随都沿地面</span>
              </div>
              <input v-model="groundEnabled" type="checkbox" @change="onGroundChange" />
            </label>
          </div>

          <div class="group" id="p-inter">
            <h3 class="group-title">互动</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>点击音效</b>
                <span class="desc">点击桌宠时随机播放皮肤包里的音效</span>
              </div>
              <input v-model="soundEnabled" type="checkbox" @change="onSoundChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>点击气泡</b>
                <span class="desc">点击桌宠时随机弹出皮肤包配置的对话气泡</span>
              </div>
              <input v-model="bubbleEnabled" type="checkbox" @change="onBubbleChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>待机闲聊</b>
                <span class="desc">空闲时每隔一阵随机播一条动作和语音（有台词的皮肤会配气泡）</span>
              </div>
              <input v-model="ambientEnabled" type="checkbox" @change="onAmbientChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>视角跟随</b>
                <span class="desc">眼神看向鼠标方向，鼠标停下一会儿后会慢慢回正</span>
              </div>
              <input v-model="gazeEnabled" type="checkbox" @change="onGazeChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>打字反应</b>
                <span class="desc">你打字时桌宠跟着点头（BongoCat 式）。需要全局键盘监听（仅计数不记录内容），首次开启会询问</span>
              </div>
              <input v-model="typingEnabled" type="checkbox" @change="onTypingChange" />
            </label>
            <div class="drawer" :class="{ open: drawerOpen('pet.beat') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('pet.beat')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>音乐与节拍</b>
                <span class="drawer-hint">{{ musicEnabled ? '跟随节拍点头' : '已关闭' }}</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <label class="row clickable">
              <div class="row-main">
                <b>音乐节拍</b>
                <span class="desc">直接听系统正在播放的声音（系统音频环回，戴耳机也有效），检测到节奏跟着拍子点头；环回不可用时回退麦克风拾音</span>
              </div>
              <input v-model="musicEnabled" type="checkbox" @change="onMusicChange" />
            </label>
            <div class="row sub" :class="{ off: !musicEnabled }">
              <div class="row-main">
                <b>节拍灵敏度</b>
                <span class="desc">越大越容易跟着动（1=只有很重的鼓点，10=轻轻哼歌也会点头）</span>
              </div>
              <div class="side">
                <input v-model.number="reactSense" type="range" min="1" max="10" step="1" @change="onReactSenseChange" />
                <span class="pct">{{ reactSense }}</span>
              </div>
            </div>
                </div>
              </div>
            </div>

            <label class="row clickable">
              <div class="row-main">
                <b>AI 对话</b>
                <span class="desc">开启后可以右键桌宠和它聊天（需要先在全局设置里配置 AI 服务）</span>
              </div>
              <input v-model="chatEnabled" type="checkbox" @change="onChatEnabledChange" />
            </label>
            <div :class="{ row: true, sub: true, off: !chatEnabled }">
              <div class="row-main">
                <b>AI 人设</b>
                <span class="desc">默认用皮肤自带人设（换皮肤 = 换性格）；也可改用自定义预设（在全局设置 → AI 对话里编辑）</span>
              </div>
              <select
                class="txt"
                :disabled="!chatEnabled"
                @change="updateSelected({ personaPreset: ($event.target as HTMLSelectElement).value })"
              >
                <option value="" :selected="!personaPreset">皮肤自带</option>
                <option v-for="p in presetRows" :key="p.id" :value="p.id" :selected="personaPreset === p.id">
                  {{ p.name || p.id }}
                </option>
              </select>
            </div>
          </div>

          <div class="group" id="p-manage">
            <h3 class="group-title">管理</h3>
            <div class="row">
              <div class="row-main">
                <b>窗口位置</b>
                <span class="desc">拖动或散步结束后自动记忆位置</span>
              </div>
              <button class="ghost" @click="onResetPosition">重置位置</button>
            </div>
            <div class="row">
              <div class="row-main">
                <b>复制这只</b>
                <span class="desc">再添一只同样偏好和大小的桌宠</span>
              </div>
              <button class="ghost" :disabled="busy || pets.length >= 6" @click="duplicateSelected">
                复制
              </button>
            </div>
            <div class="row">
              <div class="row-main">
                <b>移除这只</b>
                <span class="desc">从桌面移除（至少保留一只）</span>
              </div>
              <button class="ghost danger" :disabled="busy || pets.length <= 1" @click="removeSelected">
                移除
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 全局设置 -->
      <section v-else-if="view === 'global'" class="pane">
        <div class="pane-head">
          <div class="pane-title">
            <b>全局设置</b>
            <span class="desc">作用于全部桌宠</span>
          </div>
        </div>
        <!-- 分组导航：长页一键跳转（不用滚四屏找设置） -->
        <div class="group-nav">
          <button
            v-for="g in globalNav"
            :key="g.id"
            :class="{ on: activeGroup === g.id }"
            @click="jumpToGroup(g.id)"
          >
            {{ g.label }}
          </button>
        </div>
        <div class="groups">
          <div class="group" id="g-sound">
            <h3 class="group-title">声音与气泡</h3>
            <div class="row">
              <div class="row-main">
                <b>音量</b>
                <span class="desc">音效播放的音量大小（全部桌宠共用）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="volumePercent"
                  type="range"
                  min="0"
                  max="100"
                  step="5"
                  @change="onVolumeChange"
                />
                <span class="pct">{{ volumePercent }}%</span>
              </div>
            </div>
            <label class="row clickable">
              <div class="row-main">
                <b>互动音效</b>
                <span class="desc">动森风拟声：聊天气泡"动物语"、语音开始/结束、任务完成提示（全部桌宠共用）</span>
              </div>
              <input v-model="sfxEnabled" type="checkbox" @change="onSfxChange" />
            </label>
            <div class="row">
              <div class="row-main">
                <b>气泡停留</b>
                <span class="desc">气泡在头顶停留的时长（全部桌宠共用）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="bubbleSeconds"
                  type="range"
                  min="1"
                  max="6"
                  step="0.5"
                  @change="onBubbleSecChange"
                />
                <span class="pct wide">{{ bubbleSeconds.toFixed(1) }} 秒</span>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <b>闲聊间隔</b>
                <span class="desc">空闲时桌宠隔多久可能自己说说话（最短间隔，实际随机浮动）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="ambientIntervalSec"
                  type="range"
                  min="15"
                  max="360"
                  step="5"
                  @change="onAmbientIntervalChange"
                />
                <span class="pct wide">{{ ambientIntervalSec }} 秒起</span>
              </div>
            </div>
          </div>

          <div class="group" id="g-physics">
            <h3 class="group-title">抛掷物理</h3>
            <div class="row">
              <div class="row-main">
                <b>重力</b>
                <span class="desc">抛出去后的下坠加速度（任务栏模式生效），越大摔得越快</span>
              </div>
              <div class="side">
                <input
                  v-model.number="gravity"
                  type="range"
                  min="1000"
                  max="8000"
                  step="250"
                  @change="onGravityChange"
                />
                <span class="pct wide">{{ gravity }} px/s²</span>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <b>弹性</b>
                <span class="desc">撞墙和落地时的反弹强度，0% 落地不弹直接趴下</span>
              </div>
              <div class="side">
                <input
                  v-model.number="bouncePercent"
                  type="range"
                  min="0"
                  max="80"
                  step="5"
                  @change="onBounceChange"
                />
                <span class="pct">{{ bouncePercent }}%</span>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <b>抛掷门槛</b>
                <span class="desc">松手速度超过它才会惯性滑行，低于则直接落下（调低更容易甩飞）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="flingMinSpeed"
                  type="range"
                  min="100"
                  max="500"
                  step="10"
                  @change="onFlingMinChange"
                />
                <span class="pct wide">{{ flingMinSpeed }} px/s</span>
              </div>
            </div>
          </div>

          <div class="group" id="g-ai">
            <h3 class="group-title">AI 对话</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>启用 AI 聊天</b>
                <span class="desc">配置 OpenAI 兼容 API 后，右键桌宠 → 和它聊天；皮肤包的人设就是它的性格</span>
              </div>
              <input v-model="llmEnabled" type="checkbox" @change="onLlmToggle" />
            </label>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>服务预设</b>
                <span class="desc">点一下填入常用服务的地址与模型；其他 OpenAI 兼容服务选「自定义」粘贴地址即可</span>
              </div>
              <div class="seg">
                <button
                  v-for="p in LLM_PROVIDERS"
                  :key="p.key"
                  :class="{ on: llmProviderKey === p.key }"
                  :disabled="!llmEnabled"
                  @click="applyProvider(p)"
                >
                  {{ p.name }}
                </button>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>API 地址</b>
                <span class="desc">OpenAI 兼容根地址，通常以 /v1 结尾</span>
              </div>
              <input
                ref="apiUrlEl"
                v-model="llmBaseUrl"
                class="txt wide"
                type="text"
                placeholder="https://api.openai.com/v1"
                :disabled="!llmEnabled"
                @change="patchLlm({ baseUrl: llmBaseUrl })"
              />
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>模型</b>
                <span class="desc">对话使用的模型名；点「获取列表」从服务商拉取可选模型（输入框下拉选择）</span>
              </div>
              <div class="side">
                <input
                  v-model="llmModel"
                  class="txt"
                  type="text"
                  list="llm-model-list"
                  placeholder="模型名（如 deepseek-flash）"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ model: llmModel })"
                />
                <button class="ghost sm" :disabled="!llmEnabled || llmModelsBusy" @click="fetchModels">
                  {{ llmModelsBusy ? '获取中…' : '获取列表' }}
                </button>
              </div>
              <datalist id="llm-model-list">
                <option v-for="m in llmModels" :key="m" :value="m" />
              </datalist>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>API key</b>
                <span class="desc">保存在 Windows 凭据管理器，不写入设置文件</span>
              </div>
              <div class="side">
                <input
                  v-model="llmApiKey"
                  class="txt"
                  type="password"
                  :placeholder="llmApiKeySet ? '已保存（输入新值覆盖）' : '粘贴 API key'"
                  :disabled="!llmEnabled"
                  @keydown.enter.prevent="saveApiKey"
                />
                <button v-if="currentSignup" class="ghost sm" :disabled="!llmEnabled" @click="openSignup">申请 key ↗</button>
                <button v-if="llmApiKeySet" class="ghost sm" :disabled="!llmEnabled" @click="clearApiKey">清除</button>
                <button class="ghost sm" :disabled="!llmEnabled || !llmApiKey.trim()" @click="saveApiKey">保存</button>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>连接测试</b>
                <span class="desc">发一条 1 token 请求验证地址、key 与模型都可用</span>
              </div>
              <div class="side">
                <span v-if="llmTestMsg" class="test-result" :class="{ ok: llmTestOk, err: !llmTestOk }">{{ llmTestMsg }}</span>
                <button class="ghost sm" :disabled="!llmEnabled || llmTesting" @click="onLlmTest">
                  {{ llmTesting ? '测试中…' : '测试连接' }}
                </button>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('ai.adv') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('ai.adv')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>连接档案与高级参数</b>
                <span class="drawer-hint">配置档案 · 温度 · 记忆 · 工具</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>我的配置</b>
                <span class="desc">把当前 API 地址 + 模型存成一键切换的配置（多家中转/自建服务随意组合，key 共用）</span>
              </div>
              <div class="side">
                <input
                  ref="profileNameEl"
                  v-model="newProfileName"
                  class="txt"
                  type="text"
                  placeholder="配置名（如 中转A）"
                  :disabled="!llmEnabled"
                  @keydown.enter.prevent="saveCurrentProfile"
                />
                <button class="ghost sm" :disabled="!llmEnabled || !llmBaseUrl.trim()" @click="saveCurrentProfile">存当前</button>
              </div>
            </div>
            <div v-if="llmProfiles.length > 0" :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>已存配置</b>
                <span class="desc">点击应用；旁边的 × 删除</span>
              </div>
              <div class="side">
                <span v-for="p in llmProfiles" :key="p.id" class="profile-chip" :class="{ off: !llmEnabled }">
                  <button class="chip-apply" :title="`${p.baseUrl} · ${p.model || '模型同上'}`" @click="applyProfile(p)">{{ p.name }}</button>
                  <button class="chip-del" title="删除这份配置" @click="removeProfile(p.id)">×</button>
                </span>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>回复温度</b>
                <span class="desc">越高越活泼跳脱，越低越稳</span>
              </div>
              <div class="side">
                <input
                  v-model.number="llmTemperature"
                  type="range"
                  min="0"
                  max="2"
                  step="0.1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ temperature: llmTemperature })"
                />
                <span class="pct">{{ llmTemperature.toFixed(1) }}</span>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>记忆轮数</b>
                <span class="desc">每次回复时携带的最近对话轮数（1 轮 = 你的一句 + 它的一句）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="llmHistoryRounds"
                  type="range"
                  min="2"
                  max="64"
                  step="2"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ historyRounds: llmHistoryRounds })"
                />
                <span class="pct">{{ llmHistoryRounds }} 轮</span>
              </div>
            </div>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>闲聊接入 AI</b>
                <span class="desc">待机闲聊由模型按当前时间与人设现编（深夜劝睡、早安祝福、生活化互动），每次换角度不重复；AI 闲聊节奏比普通闲聊慢（约几分钟一次、每次一句话的轻量请求）。闲聊频率在 声音与气泡 → 闲聊间隔 里调</span>
              </div>
              <input v-model="llmAmbient" type="checkbox" :disabled="!llmEnabled" @change="patchLlm({ llmAmbient })" />
            </label>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>工具调用</b>
                <span class="desc">开启后 AI 聊天里模型可以主动调用桌宠工具：播放动作、换装、建待办/设提醒、读写剪贴板、打开/抓取网页等（调用过程会在对话里显示）</span>
              </div>
              <input v-model="llmToolsEnabled" type="checkbox" :disabled="!llmEnabled" @change="patchLlm({ toolsEnabled: llmToolsEnabled })" />
            </label>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled || !llmToolsEnabled }">
              <div class="row-main">
                <b>任务派发工具</b>
                <span class="desc">允许 AI 聊天里把编码/耗时任务派发给已配置的编程 agent（如 Claude Code）后台执行，完成后桌宠自动播报结果；也可以让它用「查询任务」追问进度</span>
              </div>
              <input v-model="llmToolTasksEnabled" type="checkbox" :disabled="!llmEnabled || !llmToolsEnabled" @change="patchLlm({ toolTasksEnabled: llmToolTasksEnabled })" />
            </label>
                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('ai.voice') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('ai.voice')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>语音输入与朗读</b>
                <span class="drawer-hint">识别引擎 · 语音快捷键 · TTS</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>语音识别引擎</b>
                <span class="desc">麦克风说话转文字。云端 = 服务商 /audio/transcriptions（OpenAI whisper 等，需下方地址）；本地 = SenseVoiceSmall 离线识别（约 239MB 模型，录音不出机器、零调用费用）</span>
              </div>
              <div class="seg">
                <button :class="{ on: asrEngine === 'cloud' }" @click="setAsrEngine('cloud')">云端 API</button>
                <button :class="{ on: asrEngine === 'local' }" @click="setAsrEngine('local')">本地离线</button>
              </div>
            </div>
            <div class="row sub">
              <div class="row-main">
                <b>语音快捷键</b>
                <span class="desc">全局按住 Alt+Q 说话，松开自动发送；识别文字实时显示在桌宠气泡里。对最近交互过的桌宠生效（长按桌宠身体是同款输入）</span>
                <span v-if="hotkeyError" class="desc warn">Alt+Q 当前不可用：{{ hotkeyError }}。多为其他软件已占用该热键，关掉占用方后重启本应用即可恢复。</span>
              </div>
            </div>
            <template v-if="asrEngine === 'cloud'">
              <div :class="{ row: true, sub: true, off: !llmEnabled }">
                <div class="row-main">
                  <b>识别模型</b>
                  <span class="desc">需服务商支持 /audio/transcriptions（OpenAI whisper 系列 / 智谱 glm-asr 等），与对话服务不同家时在下面单独填地址</span>
                </div>
                <div class="side">
                  <input
                    v-model="llmAsrModel"
                    class="txt"
                    type="text"
                    placeholder="whisper-1"
                    :disabled="!llmEnabled"
                    @change="patchLlm({ asrModel: llmAsrModel })"
                  />
                </div>
              </div>
              <div :class="{ row: true, sub: true, off: !llmEnabled }">
                <div class="row-main">
                  <b>识别服务地址</b>
                  <span class="desc">留空 = 复用上方 API 地址</span>
                </div>
                <input
                  v-model="llmAsrBaseUrl"
                  class="txt wide"
                  type="text"
                  placeholder="https://api.openai.com/v1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ asrBaseUrl: llmAsrBaseUrl })"
                />
              </div>
            </template>
            <template v-else>
              <div class="row sub">
                <div class="row-main">
                  <b>本地识别模型</b>
                  <span class="desc">SenseVoiceSmall（中/英/日/韩/粤），int8 量化约 239MB，下载后离线可用</span>
                </div>
                <div class="side">
                  <template v-if="asrDownloading">
                    <span class="pct wide">{{ asrDownloadPct }}</span>
                  </template>
                  <template v-else-if="asrLocal.installed">
                    <span class="pct wide">{{ (asrLocal.modelBytes / 1024 / 1024).toFixed(0) }} MB 已就绪</span>
                    <button class="ghost sm" @click="deleteLocalModel">删除</button>
                  </template>
                  <button v-else class="ghost sm" @click="downloadLocalModel">下载模型</button>
                </div>
              </div>
              <div v-if="asrDownloading" class="row sub">
                <div class="dl-bar">
                  <div class="dl-fill" :style="{ width: asrDownloadPct }"></div>
                </div>
              </div>
            </template>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>语音朗读（TTS）</b>
                <span class="desc">回复同时转成语音读出来（OpenAI 兼容 /v1/audio/speech；本地 Ollama 不支持时请关闭）</span>
              </div>
              <input v-model="ttsEnabled" type="checkbox" :disabled="!llmEnabled" @change="patchLlm({ ttsEnabled })" />
            </label>
            <div v-if="ttsEnabled" :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>TTS 音色 / 模型</b>
                <span class="desc">音色由服务商提供（如 alloy / nova / shimmer）</span>
              </div>
              <div class="side">
                <input
                  v-model="ttsVoice"
                  class="txt"
                  type="text"
                  placeholder="alloy"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ ttsVoice })"
                />
                <input
                  v-model="ttsModel"
                  class="txt"
                  type="text"
                  placeholder="tts-1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ ttsModel })"
                />
              </div>
            </div>
            <div v-if="ttsEnabled" :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>朗读语速</b>
                <span class="desc">0.5 慢速 – 2.0 快速</span>
              </div>
              <div class="side">
                <input
                  v-model.number="ttsSpeed"
                  type="range"
                  min="0.5"
                  max="2"
                  step="0.1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ ttsSpeed: ttsSpeed })"
                />
                <span class="pct">{{ ttsSpeed.toFixed(1) }}x</span>
              </div>
            </div>
                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('ai.presets') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('ai.presets')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>人设预设</b>
                <span class="drawer-hint">{{ presetRows.length }} 个预设 · 每只桌宠可选用</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div class="row" :class="{ off: !llmEnabled }">
              <div class="row-main">
                <b>人设预设</b>
                <span class="desc">自定义 system prompt 与回复语言；在桌宠设置 → 互动 → AI 人设里给每只桌宠选用</span>
              </div>
              <div class="side">
                <button class="ghost sm" :disabled="!llmEnabled" @click="addPreset">添加</button>
                <button class="ghost sm" :disabled="!llmEnabled" @click="savePresets">保存</button>
              </div>
            </div>
            <div v-for="(p, i) in presetRows" :key="p.id" class="pr-card" :class="{ off: !llmEnabled }">
              <div class="pr-line">
                <input v-model="p.name" class="txt" placeholder="预设名称（如 猫娘）" />
                <select v-model="p.language" class="txt" title="回复语言">
                  <option v-for="l in PRESET_LANGS" :key="l.v" :value="l.v">{{ l.label }}</option>
                </select>
                <button class="ag-del" title="删除这个预设" @click="removePreset(i)">×</button>
              </div>
              <textarea
                v-model="p.prompt"
                class="pr-prompt"
                rows="3"
                placeholder="人设正文（system prompt），如：你是黏人的猫娘助手，说话带喵～"
                spellcheck="false"
              ></textarea>
            </div>
                </div>
              </div>
            </div>
          </div>
          <div class="group" id="g-agent">
            <h3 class="group-title">Agent 协作</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>Agent 通知网关</b>
                <span class="desc">本机通知服务：编码 agent 完成任务时桌宠播报（MCP / hooks / HTTP 接入）</span>
              </div>
              <input v-model="agentNotifyEnabled" type="checkbox" @change="patchAgentNotify({ enabled: agentNotifyEnabled })" />
            </label>
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>端口</b>
                <span class="desc">只监听本机回环地址，外部机器无法访问</span>
              </div>
              <input
                v-model.number="agentPort"
                class="txt"
                type="number"
                min="1024"
                max="65535"
                :disabled="!agentNotifyEnabled"
                @change="onAgentPortChange"
              />
            </div>
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>访问令牌</b>
                <span class="desc">接入方请求头需带 Authorization: Bearer 令牌；重新生成后旧令牌立即失效</span>
              </div>
              <div class="side">
                <input class="txt mono" :value="agentToken" readonly :disabled="!agentNotifyEnabled" />
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="regenToken">重新生成</button>
                <button class="ghost sm" :disabled="!agentNotifyEnabled || !agentToken" @click="copyText(agentToken, '令牌')">复制</button>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('agent.access') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('agent.access')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>接入方式：MCP / Hooks</b>
                <span class="drawer-hint">MCP 地址 · CLI 命令 · hooks 模板</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>MCP 接入</b>
                <span class="desc">在 agent 的 MCP 设置里添加服务器：地址 {{ mcpUrl }}，鉴权类型选 Bearer、令牌填下方访问令牌；agent 即可自主调用 notify_user 播报任务结果</span>
              </div>
              <div class="side">
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="copyText(mcpUrl, 'MCP 地址')">复制地址</button>
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="copyText(mcpAddCommand, 'CLI 接入命令')">CLI 命令</button>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>Claude Code hooks 模板</b>
                <span class="desc">复制后并入 ~/.claude/settings.json：每次任务结束自动播报（确定性触发，不依赖模型自觉）</span>
              </div>
              <div class="side">
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="copyText(claudeHooksJson, 'hooks 模板')">复制 JSON</button>
              </div>
            </div>
                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('agent.tasks') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('agent.tasks')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>任务 agent 配置</b>
                <span class="drawer-hint">{{ agentRows.length }} 个可派发目标</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div class="row" :class="{ off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>任务 agent 配置</b>
                <span class="desc">聊天窗「任务」模式派发目标：填一个可执行命令（主流编码 agent 都提供命令入口）；参数一行一个，{prompt} 会替换成任务内容</span>
              </div>
              <div class="side">
                <button class="ghost sm" @click="addAgent">添加</button>
                <button class="ghost sm" @click="saveAgents">保存</button>
              </div>
            </div>
            <div v-for="(r, i) in agentRows" :key="r.id" class="ag-card" :class="{ off: !agentNotifyEnabled }">
              <div class="ag-line">
                <input v-model="r.name" class="txt" placeholder="名称（如 Codex）" />
                <input v-model="r.id" class="txt mono id" placeholder="id" spellcheck="false" />
                <button class="ag-del" title="删除这个 agent" @click="removeAgent(i)">×</button>
              </div>
              <div class="ag-line">
                <input v-model="r.command" class="txt mono grow" placeholder="命令（如 claude / codex）" spellcheck="false" />
              </div>
              <textarea
                v-model="r.argsText"
                class="ag-args"
                rows="2"
                placeholder="参数，一行一个；{prompt} = 任务内容"
                spellcheck="false"
              ></textarea>
            </div>
                </div>
              </div>
            </div>
          </div>

          <div class="group" id="g-remind">
            <h3 class="group-title">提醒</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>启用提醒</b>
                <span class="desc">到点时桌宠头顶会挂出提示卡，点击桌宠本体确认（聊天进行中会自动等聊完再弹）</span>
              </div>
              <input v-model="reminders.enabled" type="checkbox" @change="queueRemindSave" />
            </label>

            <div class="drawer" :class="{ open: drawerOpen('remind.alarm') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.alarm')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>闹钟</b>
                <span class="drawer-hint">{{ reminders.alarms.length }} 条闹钟</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 闹钟 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>闹钟</b>
                <span class="desc">每周固定时刻，或「N 分钟后」倒计时（可循环）；可指定由哪只桌宠提醒</span>
                <div v-for="a in reminders.alarms" :key="a.id" class="rm-item">
                  <input v-model="a.on" type="checkbox" title="启用" @change="queueRemindSave" />
                  <select v-model="a.mode" class="rm-mode" @change="onAlarmMode(a)">
                    <option value="weekly">每周</option>
                    <option value="after">倒计时</option>
                  </select>
                  <template v-if="a.mode === 'weekly'">
                    <input v-model="a.time" type="time" class="rm-time" @change="queueRemindSave" />
                    <button
                      v-for="(lbl, d) in DAY_LABELS"
                      :key="d"
                      type="button"
                      class="rm-day"
                      :class="{ on: a.days.includes(d) }"
                      @click="toggleAlarmDay(a, d)"
                    >
                      {{ lbl }}
                    </button>
                  </template>
                  <template v-else>
                    <span class="rm-after">
                      <input v-model.number="a.afterMin" type="number" min="1" max="1440" @change="queueRemindSave" /> 分钟后
                    </span>
                    <label class="rm-inline"><input v-model="a.repeat" type="checkbox" @change="queueRemindSave" />循环</label>
                  </template>
                  <input v-model="a.memo" class="rm-memo" placeholder="备注（可选）" maxlength="40" @change="queueRemindSave" />
                  <select v-model="a.target" class="rm-target" @change="queueRemindSave">
                    <option value="all">全部桌宠</option>
                    <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
                  </select>
                  <button type="button" class="rm-x" title="删除" @click="removeAlarm(a.id)">×</button>
                </div>
                <button type="button" class="rm-add" @click="addAlarm">＋ 添加闹钟</button>
              </div>
            </div>

                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('remind.pill') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.pill')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>吃药提醒</b>
                <span class="drawer-hint">{{ reminders.pill.times.length }} 个时段</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 吃药 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>吃药提醒</b>
                <span class="desc">每天多个时段提醒；点击桌宠确认即记录当天已服</span>
                <div class="rm-item">
                  <input v-model="reminders.pill.on" type="checkbox" @change="queueRemindSave" />
                  <button
                    v-for="t in reminders.pill.times"
                    :key="t"
                    type="button"
                    class="rm-day on"
                    :title="t"
                    @click="reminders.pill.times = reminders.pill.times.filter((x) => x !== t); queueRemindSave()"
                  >
                    {{ t }} ×
                  </button>
                  <button type="button" class="rm-add slim" :disabled="reminders.pill.times.length >= 8" @click="addPillTime">＋ 时段</button>
                  <input v-model="reminders.pill.memo" class="rm-memo" placeholder="药名/备注" maxlength="40" @change="queueRemindSave" />
                  <label class="rm-inline"><input v-model="reminders.pill.track" type="checkbox" @change="queueRemindSave" />打卡</label>
                  <button type="button" class="rm-test" @click="testRemind('pill')">试一下</button>
                </div>
              </div>
            </div>

                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('remind.water') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.water')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>喝水提醒</b>
                <span class="drawer-hint">{{ reminders.water.from }}–{{ reminders.water.to }}</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 喝水 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>喝水提醒</b>
                <span class="desc">在时间段内按间隔提醒</span>
                <div class="rm-item">
                  <input v-model="reminders.water.on" type="checkbox" @change="queueRemindSave" />
                  <span class="rm-after">每隔</span>
                  <select v-model.number="reminders.water.everyMin" class="rm-mode" @change="queueRemindSave">
                    <option :value="30">30 分钟</option>
                    <option :value="45">45 分钟</option>
                    <option :value="60">60 分钟</option>
                    <option :value="90">90 分钟</option>
                    <option :value="120">2 小时</option>
                  </select>
                  <input v-model="reminders.water.from" type="time" class="rm-time" @change="queueRemindSave" />
                  <span class="rm-after">至</span>
                  <input v-model="reminders.water.to" type="time" class="rm-time" @change="queueRemindSave" />
                  <button
                    v-for="(lbl, d) in DAY_LABELS"
                    :key="d"
                    type="button"
                    class="rm-day"
                    :class="{ on: reminders.water.days.includes(d) }"
                    @click="reminders.water.days = reminders.water.days.includes(d) ? reminders.water.days.filter((x) => x !== d) : [...reminders.water.days, d].sort((x, y) => x - y); queueRemindSave()"
                  >
                    {{ lbl }}
                  </button>
                  <button type="button" class="rm-test" @click="testRemind('water')">试一下</button>
                </div>
              </div>
            </div>

                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('remind.todo') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.todo')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>待办清单</b>
                <span class="drawer-hint">{{ reminders.todo.items.length }} 项待办</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 待办 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>待办清单</b>
                <span class="desc">按间隔提醒第一条未完成项；全部完成即安静</span>
                <div class="rm-item">
                  <input v-model="reminders.todo.on" type="checkbox" @change="queueRemindSave" />
                  <span class="rm-after">每隔</span>
                  <select v-model.number="reminders.todo.everyMin" class="rm-mode" @change="queueRemindSave">
                    <option :value="30">30 分钟</option>
                    <option :value="60">60 分钟</option>
                    <option :value="120">2 小时</option>
                    <option :value="240">4 小时</option>
                  </select>
                  <button type="button" class="rm-test" @click="testRemind('todo')">试一下</button>
                </div>
                <div v-for="it in reminders.todo.items" :key="it.id" class="rm-item todo">
                  <input v-model="it.done" type="checkbox" title="完成" @change="queueRemindSave" />
                  <input v-model="it.text" class="rm-memo grow" placeholder="要做什么…" maxlength="60" @change="onTodoItemChange" />
                  <button type="button" class="rm-x" title="删除" @click="reminders.todo.items = reminders.todo.items.filter((x) => x.id !== it.id); queueRemindSave()">×</button>
                </div>
                <button type="button" class="rm-add" @click="addTodo">＋ 添加待办</button>
              </div>
            </div>
                </div>
              </div>
            </div>
          </div>

          <div class="group" id="g-window">
            <h3 class="group-title">窗口与系统</h3>
            <div class="row">
              <div class="row-main">
                <b>界面主题</b>
                <span class="desc">设置 / 聊天 / 菜单 / 输入条统一换肤；跟随系统 = Windows 深色模式切换时自动跟随（气泡颜色由皮肤包自带，不随此设置）</span>
              </div>
              <div class="seg">
                <button :class="{ on: uiTheme === 'system' }" @click="setUiThemePref('system')">跟随系统</button>
                <button :class="{ on: uiTheme === 'light' }" @click="setUiThemePref('light')">浅色</button>
                <button :class="{ on: uiTheme === 'dark' }" @click="setUiThemePref('dark')">深色</button>
              </div>
            </div>
            <label class="row clickable">
              <div class="row-main">
                <b>窗口置顶</b>
                <span class="desc">统一设置所有桌宠窗口的置顶状态</span>
              </div>
              <input v-model="alwaysOnTop" type="checkbox" @change="onTopChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>开机自启</b>
                <span class="desc">登录 Windows 后自动运行全部桌宠</span>
              </div>
              <input v-model="autoStart" type="checkbox" @change="onAutoStartChange" />
            </label>
          </div>
        </div>
      </section>

      <!-- 皮肤库 -->
      <section v-else-if="view === 'packs'" class="pane">
        <template v-if="!editing">
          <div class="pane-head">
            <div class="ctx">
              <span class="desc">作用于</span>
              <select v-model="packsTargetId" title="点皮肤 = 给这只桌宠换装">
                <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
              </select>
              <span v-if="targetPackName" class="tag on">使用中：{{ targetPackName }}</span>
            </div>
          </div>

          <div class="pack-tools">
            <input v-model="packQuery" class="search" type="search" placeholder="搜索皮肤名称或 id…" />
            <select v-model="packSort" title="排序方式">
              <option value="name">按名称</option>
              <option value="engine">按引擎</option>
              <option value="recent">按导入时间</option>
            </select>
          </div>

          <div class="actions">
            <button class="primary" :disabled="busy" @click="importFolder">导入模型文件夹</button>
            <button class="primary ghost-btn" :disabled="busy" @click="importImages">导入图片帧</button>
            <button class="primary ghost-btn" :disabled="busy" @click="importGif">导入 GIF</button>
            <button class="primary ghost-btn" :disabled="busy" @click="importZip">导入 ZIP</button>
          </div>

          <p class="hint-line">也可以把模型文件夹 / zip / PNG / GIF 直接拖进本窗口导入</p>

          <ul class="packs">
            <PackCard
              v-for="p in visiblePacks"
              :key="p.id"
              :pack="p"
              :thumb="thumbs[p.id] ?? null"
              :active="p.id === targetPackId"
              :expanded="expandedPackId === p.id"
              :details="packDetails[p.id] ?? null"
              @activate="activate(p)"
              @details="toggleDetails(p)"
              @edit="editing = p"
              @export="exportPack(p)"
              @rename="renamePack(p)"
              @folder="openPackFolder(p)"
              @json="editManifest(p)"
              @reload="reloadPack(p)"
              @remove="remove(p)"
            />
          </ul>

          <p v-if="packs.length === 0" class="empty">
            暂无皮肤包。可导入 Live2D 模型文件夹、PNG 图片（多张=动画）、GIF 动图或含
            petpack.json 的皮肤 zip。
          </p>
          <p v-else-if="visiblePacks.length === 0" class="empty">没有匹配「{{ packQuery }}」的皮肤</p>

          <p class="hint">
            点击皮肤即给上方选中的桌宠换上；同一皮肤可以同时用在多只桌宠上。
            支持的导入方式：Live2D 模型文件夹（.model3.json 或解包的 model*.json）→ 自动生成配置；
            多张 PNG → 序列帧动画；单张 PNG → 静态桌宠；GIF → 自动抽帧。
            PSD 素材可先把各图层导出为 PNG 再批量导入。导入后点「编辑器」精调动作与文案。
          </p>
        </template>
        <PackEditor
          v-else
          :pack="editing"
          @saved="onEditorSaved"
          @cancel="editing = null"
        />
      </section>

      <!-- 关于 -->
      <!-- 对话记录（完整对话链，含工具调用） -->
      <section v-else-if="view === 'history'" class="pane">
        <div class="pane-head">
          <div class="pane-title">
            <b>对话记录</b>
            <span class="pane-sub">完整对话链 · 工具调用</span>
          </div>
          <div class="side">
            <select v-model="histPetId" class="txt" @change="onHistPetChange">
              <option v-if="pets.length === 0" value="" disabled>还没有桌宠</option>
              <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
            </select>
            <button class="ghost sm" :disabled="histSessions.length === 0" @click="clearHistAll">清空全部</button>
          </div>
        </div>

        <div class="hist-body">
          <div class="hist-sessions">
            <div v-if="histSessions.length === 0" class="hist-empty">还没有对话记录</div>
            <div
              v-for="s in histSessions"
              :key="s.id"
              class="hist-item"
              :class="{ on: s.id === histSessionId }"
              @click="openHistSession(s.id)"
            >
              <span class="hi-title">{{ s.title || '（无标题）' }}</span>
              <span class="hi-time">{{ formatTime(s.updatedAt) }}</span>
              <button class="hi-del" title="删除这个会话" @click.stop="deleteHistSession(s.id)">×</button>
            </div>
          </div>
          <div ref="histChainEl" class="hist-chain">
            <div v-if="histEntries.length === 0" class="hist-empty">
              {{ histSessionId === null ? '选择左侧会话查看完整对话链，或直接在下方开始新对话' : '这个会话没有消息' }}
            </div>
            <div
              v-for="m in histEntries"
              :key="m.id"
              class="hmsg"
              :class="m.kind"
            >
              <div v-if="m.tool" class="tool-card">
                <span class="tc-icon"><IcTool :size="13" /></span>
                <b>{{ toolLabel(m.tool.name) }}</b>
                <code class="tc-args">{{ toolArgsSummary(m.tool.name, m.tool.args) }}</code>
                <span class="tc-result">{{ m.tool.pending ? '调用中…' : m.tool.result }}</span>
              </div>
              <span v-else class="plain">{{ m.text }}<span v-if="m.streaming" class="hcursor">▌</span></span>
            </div>
          </div>
        </div>

        <!-- 对话入口：这里既是日志视图，也能直接聊 -->
        <div class="hist-composer">
          <button class="ghost sm" title="开始新对话" @click="newHistConversation"><IcPlus :size="13" /></button>
          <input
            v-model="histDraft"
            class="txt grow"
            type="text"
            :placeholder="histPetId ? `和 ${petLabel(histPet() ?? pets[0])} 说点什么…（Enter 发送）` : '先选一只桌宠'"
            :disabled="!histPetId || histStreaming"
            @keydown="onHistKeydown"
          />
          <button v-if="histStreaming" class="ghost sm" title="停止生成" @click="stopHistStream">■</button>
          <button v-else class="ghost sm" :disabled="!histDraft.trim() || !histPetId" title="发送" @click="sendHistMessage">
            <IcSend :size="13" />
          </button>
        </div>
      </section>

      <section v-else class="pane">
        <div v-if="notice" class="notice-card" :class="{ warn: notice.level === 'warn' }">
          <div class="nc-head">
            <b>{{ notice.title }}</b>
            <span class="nc-date">{{ notice.date }}</span>
            <button v-if="noticeUnread" class="ghost sm" @click="markNoticeSeen">知道了</button>
          </div>
          <ul v-if="notice.items.length">
            <li v-for="(it, i) in notice.items" :key="i">{{ it }}</li>
          </ul>
        </div>
        <h2>Pet 桌宠</h2>
        <p class="desc">v0.2.0-dev · 通用桌宠软件：Live2D / 精灵图皮肤 · AI 对话 · 提醒 · 语音交互</p>
        <ul class="credits">
          <li>框架：Tauri 2（MIT / Apache-2.0）· Vue 3（MIT）</li>
          <li>渲染：PixiJS 7（MIT）· <a href="https://github.com/guansss/pixi-live2d-display" @click.prevent="openUrl('https://github.com/guansss/pixi-live2d-display')">pixi-live2d-display</a>（MIT）</li>
          <li>离线语音识别：Sherpa-ONNX（Apache-2.0）· SenseVoice 模型</li>
          <li>AI：OpenAI 兼容 API（对话 / 工具调用 / TTS / 语音转文字），密钥存系统凭据管理器</li>
        </ul>
      </section>
    </main>
    </div>
    <!-- /.body -->

    <!-- 添加桌宠：选皮肤弹窗（单击选中，双击直接添加，Enter 确认） -->
    <div v-if="addOpen" class="dlg-mask" @click.self="addOpen = false">
      <div ref="addDlgEl" class="dlg add-dlg" tabindex="-1" @keydown.esc="addOpen = false" @keydown.enter.prevent="confirmAdd">
        <b class="dlg-title">添加桌宠 · 选一个皮肤</b>
        <div v-if="packs.length" class="pick-grid">
          <button
            v-for="p in packs"
            :key="p.id"
            :class="{ pick: true, on: p.id === addPickId }"
            :title="p.name"
            @click="addPickId = p.id"
            @dblclick="confirmAdd"
          >
            <span class="pick-cover">
              <img v-if="thumbs[p.id]" :src="thumbs[p.id] ?? undefined" alt="" />
              <span v-else class="pick-ph">{{ p.engine === 'live2d' ? 'L2D' : 'SPR' }}</span>
              <span v-if="packUsage(p.id)" class="pick-used">已用 ×{{ packUsage(p.id) }}</span>
            </span>
            <span class="pick-name">{{ p.name }}</span>
          </button>
        </div>
        <p v-else class="empty">
          还没有可用皮肤。Live2D 模型文件夹、PNG 序列帧、GIF 或皮肤 zip 都能导入。
        </p>
        <div class="dlg-actions">
          <button class="ghost" @click="gotoPacksFromAdd">去皮肤库导入</button>
          <span class="dlg-space"></span>
          <button class="ghost" @click="addOpen = false">取消</button>
          <button class="primary" :disabled="busy || !addPickId" @click="confirmAdd">添加</button>
        </div>
      </div>
    </div>

    <!-- 重命名输入框（Enter 确定 / Esc 取消） -->
    <div v-if="nameDialog" class="dlg-mask" @click.self="settleName(false)">
      <div class="dlg">
        <b class="dlg-title">{{ nameDialog.title }}</b>
        <input
          ref="nameInput"
          v-model="nameDialog.value"
          type="text"
          maxlength="64"
          @keydown.enter.prevent="settleName(true)"
          @keydown.esc="settleName(false)"
        />
        <div class="dlg-actions">
          <button class="ghost" @click="settleName(false)">取消</button>
          <button class="primary" @click="settleName(true)">确定</button>
        </div>
      </div>
    </div>

    <AppToast />
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  padding: 0;
  height: 100%;
  background: transparent;
}

/*
 * 设置窗口主题：KawaiiLogos 风格 —— 莓白底 + 樱花粉主色 + 圆润柔和。
 * 变量定义已上移到 src/ui/theme.css 的 :root（全窗口共享的唯一事实源），
 * 窗口内所有组件（PetCard/PackCard/PackEditor/AppToast）照旧 var() 取色。
 * color-scheme：让原生 select/checkbox/时间输入随主题（本窗不透明，可安全声明）。
 */
html {
  color-scheme: light;
}
html[data-theme='dark'] {
  color-scheme: dark;
}

/* 隐藏窗口内所有滚动条（列表/面板/编辑器）：滚轮滚动仍可用，视觉更干净。
   例外：右栏 .pane 内容超四屏，完全无指示会让人不知道下面还有设置——
   给它一条极细滚动条（平时极淡、悬停加深） */
.settings *::-webkit-scrollbar {
  width: 0;
  height: 0;
}

.settings * {
  scrollbar-width: none;
}

.settings .pane {
  scrollbar-width: thin;
  scrollbar-color: var(--scrollbar-thumb) transparent;
}

.settings .pane::-webkit-scrollbar {
  width: 6px;
}

.settings .pane::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb-soft);
  border-radius: 3px;
}

.settings .pane:hover::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb-strong);
}

/* 滑杆：粉色已填充段 + 白圆拇指（原生 accent-color 的未填充段是深色，与浅色主题不符）。
   填充比例由 SettingsApp 挂载时的委托 input 监听写入每个元素的 --fill。 */
.settings input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  height: 18px;
  background: transparent;
  cursor: pointer;
}

.settings input[type='range']::-webkit-slider-runnable-track {
  height: 6px;
  border-radius: 999px;
  background: linear-gradient(
    to right,
    var(--accent) var(--fill, 50%),
    var(--panel-deep) var(--fill, 50%)
  );
}

.settings input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 16px;
  height: 16px;
  margin-top: -5px;
  border-radius: 50%;
  background: var(--panel);
  border: 2px solid var(--accent);
  box-shadow: 0 1px 4px var(--accent-shadow);
}

.settings input[type='range']:disabled::-webkit-slider-thumb {
  border-color: var(--text-4);
  box-shadow: none;
}
</style>

<style scoped>
.settings {
  box-sizing: border-box;
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  font: 14px/1.5 'Segoe UI', 'Microsoft YaHei', sans-serif;
}

/* ---------- 自绘标题栏（窗口无边框） ---------- */
.titlebar {
  flex: none;
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-left: 14px;
  background: var(--bg-side);
  border-bottom: 1px solid var(--border-soft);
  user-select: none;
}

.tb-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-3);
}

.tb-slime {
  flex: none;
}

.tb-actions {
  display: flex;
  height: 100%;
}

.tb-btn {
  width: 44px;
  height: 100%;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  display: grid;
  place-items: center;
}

.tb-btn:hover {
  background: var(--panel-hover);
  color: var(--text);
}

.tb-btn.close:hover {
  background: var(--danger);
  color: var(--accent-ink);
}

.body {
  flex: 1;
  min-height: 0;
  display: flex;
}

/* ---------- 左栏 ---------- */
.sidebar {
  width: 224px;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-side);
  border-right: 1px solid var(--border-soft);
}

.side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 14px 8px;
}

.side-title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--text-3);
}

.side-count {
  font-size: 11px;
  color: var(--text-4);
  font-variant-numeric: tabular-nums;
}

.pet-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.side-foot {
  padding: 10px;
  border-top: 1px solid var(--border-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.side-foot .add {
  margin-bottom: 6px;
}

.nav-item {
  font: inherit;
  font-size: 13px;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--text-2);
  padding: 7px 10px;
  border-radius: 6px;
  cursor: pointer;
}

.nav-item:hover {
  background: var(--panel-2);
  color: var(--text);
}

.nav-item.on {
  background: var(--panel);
  color: var(--text);
}

/* ---------- 右栏 ---------- */
.content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.pane {
  flex: 1;
  min-height: 0;
  padding: 14px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.pane-title {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.pane-title b {
  font-size: 15px;
}

.ctx {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ctx select {
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--border-soft);
  border-radius: 6px;
  padding: 5px 8px;
  font: inherit;
  font-size: 12px;
}

/* 响应式分组：窗口拉宽时自动排成两列 */
/* 分组容器：单列纵向排布。此前是 auto-fill 网格，矮分组（外观/声音）和高分组
 * （AI 对话）配对成行后行高取最大值，矮组下方留大片空白、视觉上"找不到设置"；
 * 单列总高度反而更短，配合 sticky 分组导航找东西更快 */
.groups {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 全局分组按使用频率渲染重排（DOM 顺序不动）：常用在前，手感/系统类垫后 */
#g-sound {
  order: 1;
}
#g-ai {
  order: 2;
}
#g-remind {
  order: 3;
}
#g-agent {
  order: 4;
}
#g-physics {
  order: 5;
}
#g-window {
  order: 6;
}

/* 分组跳转落点：停在 sticky 导航下方，不被导航遮住标题 */
.group {
  scroll-margin-top: 52px;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap; /* 窄窗：标题/控件自动上下堆叠，不再挤压截断 */
  gap: 8px 12px;
  padding: 12px;
  border-radius: 8px;
  background: var(--panel);
  border: 1px solid var(--border-soft);
}

/* 标题列弹性占位：宽时两栏、窄时独占一行把控件挤到下一行 */
.row .row-main {
  flex: 1 1 240px;
  min-width: 0;
}

.row .side {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
}

/* 行内文本控件宽度弹性：随容器伸缩，不再固定截断 */
.row input.txt,
.row select.txt,
.row textarea {
  width: 100%;
}

.row .side .txt {
  width: auto;
  max-width: 100%;
  flex: 1 1 140px;
}

.row .side .txt.wide {
  flex: 1 1 240px;
}

.row.clickable {
  cursor: pointer;
}

.row.clickable:hover {
  background: var(--panel-hover);
}

.row input[type='checkbox'] {
  width: 18px;
  height: 18px;
  accent-color: var(--accent);
  cursor: pointer;
}

.row input[type='range'] {
  accent-color: var(--accent);
}

/* 行内文本 / 密码输入（AI 对话等配置行） */
.row input.txt {
  width: 150px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--panel-deep);
  color: var(--text);
  font: inherit;
  font-size: 13px;
}

.row input.txt.wide {
  width: 250px;
}

/* 等宽文本（token / 命令行） */
.row input.txt.mono,
.mono {
  font-family: Consolas, 'Courier New', monospace;
  font-size: 12.5px;
}

/* ---------- Agent 协作：agent 配置卡片 ---------- */
/* ---------- AI 人设预设卡片 ---------- */
.pr-card {
  margin: 2px 0 2px 16px;
  padding: 8px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pr-card.off {
  opacity: 0.55;
  pointer-events: none;
}

.pr-line {
  display: flex;
  gap: 6px;
  align-items: center;
}

.pr-line .txt {
  width: 130px;
}

.pr-line select.txt {
  width: 100px;
  cursor: pointer;
}

.pr-prompt {
  resize: vertical;
  min-height: 56px;
  font: inherit;
  font-size: 12.5px;
  line-height: 1.55;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--panel-deep);
  color: var(--text);
  outline: none;
}

.pr-prompt:focus {
  border-color: var(--accent);
}

/* ---------- 对话记录页 ---------- */
.hist-body {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 10px;
}

.hist-sessions {
  width: 210px;
  flex: none;
  overflow-y: auto;
  scrollbar-width: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.hist-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 8px;
  border-radius: 8px;
  cursor: pointer;
  border: 1px solid transparent;
}

.hist-item:hover {
  background: var(--panel-hover);
}

.hist-item.on {
  background: var(--accent-tint);
  border-color: var(--border-soft);
}

.hi-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi-time {
  font-size: 10.5px;
  color: var(--text-4);
  flex: none;
}

.hi-del {
  border: none;
  background: transparent;
  color: var(--text-4);
  cursor: pointer;
  padding: 0 2px;
  border-radius: 6px;
  flex: none;
}

.hi-del:hover {
  color: var(--danger);
  background: var(--danger-tint);
}

.hist-chain {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  scrollbar-width: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 2px;
}

.hist-empty {
  margin: auto;
  color: var(--text-4);
  font-size: 12.5px;
  text-align: center;
  padding: 24px;
}

.hmsg {
  max-width: 88%;
  padding: 8px 12px;
  border-radius: 12px;
  font-size: 13px;
  line-height: 1.6;
  word-break: break-word;
}

.hmsg .plain {
  white-space: pre-wrap;
}

.hmsg.user {
  align-self: flex-end;
  background: var(--accent);
  color: var(--accent-ink);
  border-bottom-right-radius: 4px;
}

.hmsg.assistant {
  align-self: flex-start;
  background: var(--panel);
  border: 1px solid var(--border-soft);
  border-bottom-left-radius: 4px;
}

.hmsg.sys {
  align-self: center;
  background: var(--panel-2);
  color: var(--text-3);
  font-size: 11.5px;
  padding: 4px 12px;
}

.hmsg.tool {
  align-self: center;
  background: var(--panel-2);
  border: 1px dashed var(--border);
  padding: 5px 12px;
}

.hcursor {
  display: inline-block;
  color: var(--accent);
  animation: hist-blink 0.9s steps(1) infinite;
}

@keyframes hist-blink {
  50% {
    opacity: 0;
  }
}

/* 对话页输入行 */
.hist-composer {
  flex: none;
  display: flex;
  gap: 6px;
  align-items: center;
  padding-top: 10px;
  border-top: 1px solid var(--border-soft);
  margin-top: 10px;
}

.hist-composer .txt.grow {
  flex: 1;
  width: auto;
  padding: 8px 12px;
}

.hist-composer .ghost {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
}

.tool-card {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-2);
}

.tool-card b {
  color: var(--text);
  font-size: 12.5px;
}

.tc-icon {
  font-size: 13px;
}

.tc-args {
  font-family: Consolas, monospace;
  font-size: 11.5px;
  background: var(--panel-deep);
  border-radius: 4px;
  padding: 1px 6px;
}

.tc-result {
  color: var(--ok);
}

.ag-card {
  margin: 2px 0 2px 16px;
  padding: 8px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ag-card.off {
  opacity: 0.55;
  pointer-events: none;
}

.ag-line {
  display: flex;
  gap: 6px;
  align-items: center;
}

.ag-line .txt {
  width: 110px;
}

.ag-line .txt.grow {
  flex: 1;
  width: auto;
}

.ag-line .txt.id {
  width: 90px;
}

.ag-del {
  border: none;
  background: transparent;
  color: var(--text-4);
  font-size: 15px;
  cursor: pointer;
  padding: 0 4px;
  border-radius: 6px;
}

.ag-del:hover {
  color: var(--danger);
  background: var(--danger-tint);
}

.ag-args {
  resize: vertical;
  min-height: 44px;
  font-family: Consolas, 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.5;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--panel-deep);
  color: var(--text);
  outline: none;
}

.ag-args:focus {
  border-color: var(--accent);
}

.row input.txt:focus {
  outline: none;
  border-color: var(--accent);
}

.row input.txt::placeholder {
  color: var(--text-4);
}

.row input.txt:disabled {
  opacity: 0.6;
}

.test-result {
  max-width: 220px;
  font-size: 12px;
  text-align: right;
}

.test-result.ok {
  color: var(--ok);
}

.test-result.err {
  color: var(--danger);
}

button.sm {
  padding: 4px 10px;
  font-size: 12px;
}

.row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.side {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap; /* 小窗口下按钮组换行而不是被挤压竖排文字 */
  justify-content: flex-end;
  row-gap: 6px;
}

/* 行内按钮防挤压：竖排文字比横向溢出更难看，按钮一律不换行 */
.side button,
.seg button,
.ghost {
  white-space: nowrap;
  flex: none;
}

.seg {
  flex-wrap: wrap;
  row-gap: 2px;
}

/* 我的配置 chip（应用/删除成对） */
.profile-chip {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  overflow: hidden;
  background: var(--panel-2);
}

.profile-chip .chip-apply {
  border: none;
  background: transparent;
  font: inherit;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
  color: var(--text);
}

.profile-chip .chip-apply:hover {
  background: var(--accent-tint);
  color: var(--accent);
}

.profile-chip .chip-del {
  border: none;
  background: transparent;
  color: var(--text-4);
  font-size: 13px;
  padding: 2px 6px;
  cursor: pointer;
}

.profile-chip .chip-del:hover {
  color: var(--danger);
  background: var(--danger-tint);
}

.pct {
  min-width: 44px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.pct.wide {
  min-width: 128px;
  white-space: nowrap;
}

/* 本地模型下载进度条 */
.dl-bar {
  width: 100%;
  height: 10px;
  border-radius: 5px;
  background: var(--panel-deep);
  overflow: hidden;
}

.dl-fill {
  height: 100%;
  border-radius: 5px;
  background: linear-gradient(90deg, var(--accent), var(--accent-strong, var(--accent)));
  transition: width 0.4s ease;
}

/* 全局设置分组导航：sticky 长页跳转 chips */
.group-nav {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px 2px;
  background: linear-gradient(to bottom, var(--bg) 82%, transparent);
}

.group-nav button {
  border: 1px solid var(--border-soft);
  background: var(--panel);
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
}

.group-nav button:hover {
  color: var(--accent);
  border-color: var(--accent);
}

.group-nav button.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}

/* 设置分组 */
.group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.group-title {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 6px 2px 0;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--text-2);
}

/* 标题前的 accent 圆点：分组一眼可辨（滚动长页时的视觉锚点） */
.group-title::before {
  content: '';
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}

/* 从属设置：跟随父开关，父项关闭时整体禁用 */
.row.sub {
  margin-left: 16px;
  background: var(--panel-2);
  border-left: 2px solid var(--border-soft);
}

.row.sub b {
  font-weight: 500;
  font-size: 13px;
}

.row.off {
  opacity: 0.45;
}

.row.off input,
.row.off .seg {
  pointer-events: none;
}

/* ---------- 抽屉（组内可折叠分区）：高级/低频内容收起，展开状态记忆在本机 ---------- */
.drawer {
  margin-left: 16px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  background: var(--panel-2);
  overflow: hidden;
}

.drawer-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  background: none;
  cursor: pointer;
  text-align: left;
  color: var(--text-2);
}

.drawer-head:hover {
  color: var(--text);
}

.drawer-head b {
  font-size: 12.5px;
  font-weight: 600;
}

.drawer-head .chev {
  flex: none;
  color: var(--text-3);
  transition: transform 0.2s ease;
}

.drawer.open .drawer-head .chev {
  transform: rotate(180deg);
}

.drawer-hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* grid 0fr→1fr 折叠动画：高度自适应内容，无 max-height 硬编码 */
.drawer-body {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.22s ease;
}

.drawer.open .drawer-body {
  grid-template-rows: 1fr;
}

.drawer-in {
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 6px;
}

.drawer.open .drawer-in {
  padding-bottom: 8px;
}

/* 提醒编辑的紧凑行内控件 */
.rm-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 7px 0 0;
  padding: 7px 9px;
  background: var(--panel-2);
  border: 1px solid var(--border-soft);
  border-radius: 9px;
  font-size: 12px;
}
.rm-item.todo {
  padding: 5px 9px;
}
.rm-mode,
.rm-target {
  height: 26px;
  border: 1px solid var(--border-soft);
  border-radius: 7px;
  background: var(--panel);
  color: inherit;
  font-size: 12px;
  padding: 0 5px;
}
.rm-target {
  max-width: 150px;
}
.rm-time {
  height: 26px;
  border: 1px solid var(--border-soft);
  border-radius: 7px;
  background: var(--panel);
  color: inherit;
  font-size: 12px;
  padding: 0 5px;
}
.rm-day {
  min-width: 24px;
  height: 24px;
  padding: 0 4px;
  border: 1px solid var(--border-soft);
  border-radius: 7px;
  background: var(--panel);
  color: var(--text-3);
  font-size: 11.5px;
  cursor: pointer;
}
.rm-day.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}
.rm-after {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-2);
  font-size: 12px;
  white-space: nowrap;
}
.rm-after input {
  width: 58px;
  height: 26px;
  border: 1px solid var(--border-soft);
  border-radius: 7px;
  padding: 0 5px;
  font-size: 12px;
}
.rm-memo {
  height: 26px;
  min-width: 110px;
  flex: 1 1 110px;
  border: 1px solid var(--border-soft);
  border-radius: 7px;
  padding: 0 7px;
  font-size: 12px;
}
.rm-memo.grow {
  flex: 1 1 auto;
}
.rm-inline {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  color: var(--text-2);
  white-space: nowrap;
}
.rm-x {
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-3);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.rm-x:hover {
  background: var(--accent-tint);
}
.rm-add {
  margin-top: 7px;
  height: 28px;
  padding: 0 12px;
  border: 1px dashed var(--border-soft);
  border-radius: 8px;
  background: transparent;
  color: var(--accent-deep);
  font-size: 12px;
  cursor: pointer;
}
.rm-add.slim {
  margin-top: 0;
  height: 24px;
  padding: 0 8px;
}
.rm-add:disabled {
  opacity: 0.4;
  cursor: default;
}
.rm-test {
  height: 24px;
  padding: 0 9px;
  margin-left: auto;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}
.rm-test:hover {
  border-color: var(--accent);
  color: var(--accent);
}

/* 关于页公告卡 */
.notice-card {
  margin: 0 0 14px;
  padding: 12px 14px;
  background: var(--accent-tint);
  border: 1px solid var(--border);
  border-radius: 10px;
  font-size: 13px;
  color: var(--text);
}
.notice-card.warn {
  background: var(--warn-bg);
  border-color: var(--warn-border);
}
.notice-card .nc-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 4px;
}
.notice-card .nc-head b {
  flex: 1;
  color: var(--text);
}
.notice-card .nc-date {
  font-size: 11.5px;
  color: var(--text-3);
}
.notice-card ul {
  margin: 6px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

/* 三档分段选择 */
.seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--panel-deep);
}

.seg button {
  font: inherit;
  font-size: 12px;
  padding: 4px 14px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
}

.seg button:hover:not(:disabled) {
  color: var(--text);
}

.seg button.on {
  background: var(--accent);
  color: var(--accent-ink);
}

.desc {
  color: var(--text-3);
  font-size: 12px;
}

/* 降级提示（如 Alt+Q 被其他软件占用）：功能不可用但不阻塞使用，用警示色与说明文案区分 */
.desc.warn {
  color: var(--danger, #d9534f);
}

button {
  font: inherit;
  border: none;
  border-radius: 8px;
  padding: 6px 14px;
  cursor: pointer;
}

button.primary {
  background: linear-gradient(135deg, var(--accent-strong), var(--accent));
  color: var(--accent-ink);
  box-shadow: 0 2px 10px var(--accent-shadow);
}

button.primary:hover:not(:disabled) {
  background: linear-gradient(135deg, var(--accent), var(--accent-strong));
  box-shadow: 0 3px 14px var(--accent-shadow);
}

button.ghost {
  background: var(--border-soft);
  color: var(--text);
}

button.danger {
  color: var(--danger);
}

button:disabled {
  opacity: 0.5;
  cursor: default;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

/* 压过 button.primary 的优先级：导入区只有一个主按钮，其余安静些 */
.actions button.ghost-btn {
  background: var(--border-soft);
  color: var(--text);
}

.actions button.ghost-btn:hover:not(:disabled) {
  background: var(--border);
}

/* 导入进度条：贴窗口顶部的细条 */
.import-progress {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  background: var(--panel-deep);
  z-index: 1000;
}

.import-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.15s ease;
}

/* 整窗拖拽导入遮罩：原生 drag-drop 落点不受影响 */
.drop-mask {
  position: fixed;
  inset: 0;
  z-index: 999;
  border: 2px dashed var(--accent);
  background: rgba(253, 240, 247, 0.88);
  display: grid;
  place-items: center;
  pointer-events: none;
}

.drop-hint {
  font-size: 15px;
  font-weight: 600;
  color: var(--accent);
  background: var(--panel);
  border: 1px solid var(--accent);
  box-shadow: 0 4px 18px var(--accent-shadow);
  padding: 14px 22px;
  border-radius: 12px;
}

/* 皮肤页工具行：搜索 + 排序 */
.pack-tools {
  display: flex;
  gap: 8px;
}

.pack-tools .search {
  flex: 1;
  min-width: 0;
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--border-soft);
  border-radius: 6px;
  padding: 6px 10px;
  font: inherit;
}

.pack-tools .search::placeholder {
  color: var(--text-4);
}

.pack-tools select {
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--border-soft);
  border-radius: 6px;
  padding: 5px 8px;
  font: inherit;
}

.hint-line {
  margin: 0;
  color: var(--text-4);
  font-size: 12px;
}

.packs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tag.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 999px;
}

.empty {
  color: var(--text-3);
  font-size: 13px;
}

.hint {
  margin-top: auto;
  color: var(--text-4);
  font-size: 12px;
}

.credits {
  color: var(--text-3);
  font-size: 13px;
  padding-left: 18px;
  margin: 0;
}

/* 重命名输入框 */
.dlg-mask {
  position: fixed;
  inset: 0;
  z-index: 1100;
  background: var(--mask); /* 弹窗遮罩（token：浅色莓调 / 深色近黑） */
  display: grid;
  place-items: center;
}

.dlg {
  width: min(380px, 90vw);
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 10px 36px var(--accent-shadow);
}

.dlg-title {
  font-size: 14px;
}

.dlg input {
  font: inherit;
  background: var(--panel-deep);
  color: var(--text);
  border: 1px solid var(--border-soft);
  border-radius: 6px;
  padding: 8px;
}

.dlg input:focus {
  outline: none;
  border-color: var(--accent);
}

.dlg-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.dlg-space {
  flex: 1;
}

.dlg[tabindex='-1']:focus {
  outline: none;
}

/* 添加桌宠：皮肤选择网格 */
.add-dlg {
  width: min(520px, 92vw);
}

.pick-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
  gap: 8px;
  max-height: 320px;
  overflow-y: auto;
  padding: 2px;
}

.pick {
  font: inherit;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 10px 6px 8px;
  background: var(--panel-2);
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  cursor: pointer;
  min-width: 0;
}

.pick:hover {
  border-color: var(--border);
  background: var(--panel);
}

.pick.on {
  border-color: var(--accent);
  background: var(--accent-tint);
}

.pick-cover {
  position: relative;
  width: 56px;
  height: 56px;
  border-radius: 8px;
  background: var(--panel-deep);
  display: grid;
  place-items: center;
  overflow: hidden;
}

.pick-cover img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.pick-ph {
  font-size: 11px;
  color: var(--text-4);
}

.pick-used {
  position: absolute;
  left: 3px;
  bottom: 3px;
  font-size: 10px;
  line-height: 1.5;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(92, 68, 82, 0.72); /* 压在封面图上，用莓棕半透明 */
  color: #fff;
  font-variant-numeric: tabular-nums;
}

.pick-name {
  font-size: 12px;
  color: var(--text);
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

h2 {
  margin: 4px 0 0;
  font-size: 18px;
}
</style>
