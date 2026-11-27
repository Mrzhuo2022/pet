import { computed, nextTick, reactive, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
// confirm 必须用插件的异步 API：dialog 插件的 init 脚本把 window.confirm 覆盖成了
// async 函数（返回 Promise，恒为真值），同步 if 判断等于跳过确认直接执行
import { confirm, open, save } from '@tauri-apps/plugin-dialog';
import { openPath, openUrl } from '@tauri-apps/plugin-opener';
import { enable as enableAutoStart, disable as disableAutoStart, isEnabled as isAutoStartEnabled } from '@tauri-apps/plugin-autostart';
import { toast } from './toast';
import { buildSheet, bitmapFromBytes, base64ToBytes, dataUrlToBase64, decodeGifFrames } from '../pet/imaging';
import { coverFor, invalidateCover } from '../pet/cover';
import { fetchManifest, filterSortPacks, loadPackList, loadSettings, type AgentProfile, type AiPreset, type AppSettings, type BeatAction, type BeatStyle, type LlmProfile, type PackEntry, type PackSort, type PetInfo, type QuietMode, type UiTheme } from '../pet/petpack';
import { normReminders, rebaseReminderDraft, newRemindId, DEFAULT_REMINDERS, type ReminderSnapshot, type Reminders, type RemindAlarm, type RemindKind } from '../pet/reminders';
import { parseToolLog } from '../pet/chatLog';
import { subscribeChatStream } from '../pet/chatStream';
import { resolvePersona } from '../pet/chatPersona';
import { chatSetupIssue } from '../pet/chatSetup';
import { summarizePack, type PackSummary } from '../pet/packSummary';
import type { WalkFreq } from '../pet/types';

/**
 * 布局：左栏 = 桌宠卡片列表 + 全局入口；右栏 = 选中桌宠的设置 / 全局设置 / 皮肤库 / 关于。
 * 皮肤库的"作用于"上下文锁定到某只桌宠（从它的设置页"更换皮肤"进来），不再有"当前编辑"概念。
 */
type View = 'pet' | 'today' | 'global' | 'packs' | 'history' | 'about';
const view = ref<View>('pet');

/** 切换右侧面板（模板里的导航按钮用；直接给导入的 ref 赋值在模板编译层不可靠） */
async function setView(v: View): Promise<void> {
  if (v !== 'packs' && editing.value) {
    if (!(await confirmLeaveEditor())) return;
    editing.value = null;
  }
  view.value = v;
}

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
let closeApproved = false;
let closePending = false;
async function closeWindow(): Promise<void> {
  await settingsWin?.close();
}

const packs = ref<PackEntry[]>([]);
const thumbs = ref<Record<string, string | null>>({});
const busy = ref(false);
const editing = ref<PackEntry | null>(null);
/** 编辑器是否有未保存改动（PackEditor 同步过来）：面板导航/关窗前据此拦截确认 */
const editorDirty = ref(false);

/** 离开编辑器前的统一确认；返回 true = 可以离开（无编辑器/无改动/用户确认放弃） */
async function confirmLeaveEditor(): Promise<boolean> {
  if (!editing.value || !editorDirty.value) return true;
  return confirm('皮肤编辑器有未保存的改动，确定放弃并离开吗？', {
    title: '未保存的改动',
    kind: 'warning',
    okLabel: '放弃改动',
    cancelLabel: '继续编辑',
  });
}

/** 关窗前的确认：除了皮肤编辑器，人设预设和 agent 配置的编辑缓冲也只存在内存里。
 *  切换面板不会丢它们（所以导航不拦），关窗会——Alt+F4 / 任务栏关闭同样走这里 */
async function confirmClose(): Promise<boolean> {
  if (!(await confirmLeaveEditor())) return false;
  if (presetsDirty() || agentsDirty()) {
    return confirm('人设预设或 agent 配置有未保存的改动，确定不保存直接关闭吗？', {
      title: '未保存的改动',
      kind: 'warning',
      okLabel: '不保存，关闭',
      cancelLabel: '返回修改',
    });
  }
  return true;
}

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
/** 节拍动作：nod = 只律动；random = 随机；其余 = 当前皮肤 animations 的键 */
const beatAction = ref<BeatAction>('nod');
/** 节拍律动部位：auto / head / body */
const beatStyle = ref<BeatStyle>('auto');
/** 节拍动作下拉项：内置两项 + 当前皮肤实际拥有的动作 */
const beatActionOptions = ref<{ key: string; label: string }[]>([
  { key: 'nod', label: '仅律动' },
  { key: 'random', label: '随机动作' },
]);

/** 已知语义动作的中文名；皮肤自定义动作键原样显示 */
const BEAT_ACTION_LABELS: Record<string, string> = {
  idle: '待机',
  walk: '走路',
  drag: '拖拽',
  click: '点击动作',
  pat: '摸摸头',
  sleep: '睡觉',
  hover: '悬停',
  thinking: '思考',
  speaking: '说话',
  done: '完成动作',
  failed: '失败动作',
};

/** 皮肤动作列表异步加载的竞态守卫（baseUrl） */
let beatOptionsFor = '';

/** 从当前所选桌宠的皮肤清单读可用动作（切皮肤后选项跟着变） */
async function refreshBeatActions(): Promise<void> {
  const pet = selectedPet.value;
  const pack = pet ? packOf(pet) : undefined;
  const base = [
    { key: 'nod', label: '仅律动' },
    { key: 'random', label: '随机动作' },
  ];
  if (!pack) {
    beatActionOptions.value = base;
    return;
  }
  beatOptionsFor = pack.baseUrl;
  try {
    const m = await fetchManifest(pack.baseUrl);
    if (beatOptionsFor !== pack.baseUrl) return; // 已切到别的皮肤
    // 状态类动画（待机/走路/拖拽/睡觉）不适合当节拍动作，不列出来
    const keys = Object.keys(m.animations).filter(
      (k) => k !== 'idle' && k !== 'walk' && k !== 'drag' && k !== 'sleep',
    );
    const opts = [
      ...base,
      ...keys.map((k) => ({ key: k, label: BEAT_ACTION_LABELS[k] ?? k })),
    ];
    // 换皮肤后旧动作可能不存在：保留当前值并标注，避免下拉框空白
    if (beatAction.value && !opts.some((o) => o.key === beatAction.value)) {
      opts.push({ key: beatAction.value, label: `${beatAction.value}（当前皮肤无）` });
    }
    beatActionOptions.value = opts;
  } catch {
    if (beatOptionsFor === pack.baseUrl) beatActionOptions.value = base;
  }
}

const reactSense = ref(5);
/** Alt+Q 全局热键注册失败原因（null = 正常；被其他软件占用时只是该项不可用，不影响启动） */
const hotkeyError = ref<string | null>(null);
/** 打字反应钩子状态：null = 正常/未启用；有值 = 安装失败原因（全局页顶部提示） */
const typingError = ref<string | null>(null);
// ---------- 提醒系统 ----------
const reminders = ref<Reminders>(structuredClone(DEFAULT_REMINDERS));
const quietMode = ref<QuietMode>({ until: 0, keepAlarms: true });

async function setQuietMode(minutes: number, keepAlarms = quietMode.value.keepAlarms): Promise<void> {
  try {
    quietMode.value = await invoke<QuietMode>('set_quiet_mode', { minutes, keepAlarms });
    toast(minutes ? `勿扰 ${minutes} 分钟` : '已结束勿扰');
  } catch (e) {
    toast(`无法设置勿扰：${e}`, 'error');
  }
}

async function chatWithPet(id: string): Promise<void> {
  try {
    await invoke('open_chat', { petId: id });
  } catch (e) {
    toast(`无法打开聊天：${e}`, 'error');
  }
}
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
/**
 * 设置读取失败后置位：整份替换类保存（提醒 / 人设预设 / LLM 配置 / agent）一律拒绝。
 * 读失败时界面停在可编辑的默认值上，用户随手一存就会用默认值盖掉真实数据。
 * 下一次读取成功即解除（refreshPets 负责清）
 */
let settingsLoadFailed = false;
function commitAllowed(): boolean {
  if (!settingsLoadFailed) return true;
  toast('设置还没读取成功，已暂停保存：请稍后再试或重新打开设置', 'error');
  return false;
}

let settingsRetryTimer: number | null = null;
/** 读取失败后的重试：同一时刻只排一个；成功即解除写保护，再失败由下一次重试接手 */
function scheduleSettingsRetry(): void {
  if (settingsRetryTimer !== null) return;
  settingsRetryTimer = window.setTimeout(() => {
    settingsRetryTimer = null;
    void refreshPets();
  }, 3000);
}
const DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];
let savedReminders: ReminderSnapshot | null = null;
let deferredReminders: ReminderSnapshot | null = null;
let remindSaveRequested = false;
let remindSaveTask: Promise<void> | null = null;

function applyReminderSnapshot(snapshot: ReminderSnapshot, before?: Reminders): void {
  const latest = normReminders(snapshot.reminders);
  const draft = reminders.value;
  const baseline = before ?? savedReminders?.reminders;
  const rebased = baseline ? rebaseReminderDraft(baseline, normReminders(draft), latest) : latest;
  const known = new Set(rebased.todo.items.map((item) => item.id));
  // 空待办行是正在编辑的本地草稿，Rust 会剔除它。
  rebased.todo.items.push(...draft.todo.items.filter((item) => !item.text.trim() && !known.has(item.id)));
  reminders.value = rebased;
  // 下一次编辑以服务端快照为基准；本地草稿只留在表单中。
  savedReminders = { revision: snapshot.revision, reminders: normReminders(snapshot.reminders) };
}

function onRemindersChanged(snapshot: ReminderSnapshot): void {
  if (snapshot.revision <= (savedReminders?.revision ?? -1)) return;
  if (remindSaveTask) {
    if (!deferredReminders || snapshot.revision > deferredReminders.revision) deferredReminders = snapshot;
  } else {
    applyReminderSnapshot(snapshot);
  }
}

async function refreshReminderSnapshot(): Promise<void> {
  try {
    onRemindersChanged(await invoke<ReminderSnapshot>('get_reminders'));
  } catch (e) {
    if (!savedReminders) toast(`读取提醒失败：${e}`, 'error');
  }
}

function queueRemindSave(): void {
  if (!commitAllowed()) return;
  if (!savedReminders) {
    toast('提醒还在读取，请稍后再试', 'error');
    return;
  }
  remindSaveRequested = true;
  remindSaveTask ??= flushReminderSaves().finally(() => {
    remindSaveTask = null;
    const latest = deferredReminders;
    deferredReminders = null;
    if (latest) onRemindersChanged(latest);
    if (remindSaveRequested) queueRemindSave();
  });
}

async function flushReminderSaves(): Promise<void> {
  while (remindSaveRequested && savedReminders) {
    remindSaveRequested = false;
    const base = savedReminders;
    const edited = normReminders(reminders.value);
    try {
      const reply = await invoke<{ accepted: boolean; snapshot: ReminderSnapshot }>('set_reminders', {
        reminders: edited,
        expectedRevision: base.revision,
      });
      const latest = deferredReminders && deferredReminders.revision > reply.snapshot.revision
        ? deferredReminders : reply.snapshot;
      deferredReminders = null;
      applyReminderSnapshot(latest, reply.accepted ? edited : base.reminders);
      if (!reply.accepted && JSON.stringify(normReminders(reminders.value)) !== JSON.stringify(savedReminders.reminders)) {
        remindSaveRequested = true;
      }
    } catch (e) {
      const latest = deferredReminders;
      deferredReminders = null;
      if (latest) applyReminderSnapshot(latest, base.reminders);
      toast(`提醒保存失败：${e}`, 'error');
    }
  }
}

function setTodoDone(id: string, done: boolean): void {
  if (!commitAllowed()) return;
  const item = reminders.value.todo.items.find((todo) => todo.id === id);
  if (!item || item.done === done) return;
  item.done = done;
  item.doneAt = Math.max(Date.now(), item.doneAt + 1);
  queueRemindSave();
}

function createTodayTodo(text: string): boolean {
  if (!commitAllowed()) return false;
  const normalized = text.trim();
  if (!normalized) return false;
  if (reminders.value.todo.items.filter((item) => item.text.trim()).length >= 50) {
    toast('待办列表已满，请先整理旧待办', 'error');
    return false;
  }
  reminders.value.todo.items.push({ id: newRemindId('t'), text: normalized, done: false, doneAt: 0 });
  queueRemindSave();
  return true;
}

/** 闹钟开关：重新打开倒计时类闹钟时从现在重新计时（否则还是原来的起点，不会响） */
function onAlarmToggle(a: RemindAlarm): void {
  if (a.on && a.mode === 'after') a.startedAt = 0; // 保存时由 Rust 补当前时刻
  queueRemindSave();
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
  // 默认末位时段 +1 小时（跨午夜回绕）：不再复制末位造成重复 chip；
  // 具体时刻由用户在时段输入框里改
  const last = times[times.length - 1];
  let next = '09:00';
  const m = /^(\d{1,2}):(\d{2})$/.exec(last ?? '');
  if (m) {
    const total = (Number(m[1]) * 60 + Number(m[2]) + 60) % (24 * 60);
    next = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }
  times.push(next);
  queueRemindSave();
}

function setPillTime(i: number, v: string, el: HTMLInputElement): void {
  // time 输入被清空时还原原值（保留旧时段，不误删）
  if (!/^\d{2}:\d{2}$/.test(v)) {
    el.value = reminders.value.pill.times[i] ?? '';
    return;
  }
  reminders.value.pill.times[i] = v;
  queueRemindSave();
}

function removePillTime(i: number): void {
  reminders.value.pill.times.splice(i, 1);
  queueRemindSave();
}

function addTodo(): void {
  // 只加本地空行：落库等用户填了文本（onTodoItemChange），
  // 否则空条目先保存又被 Rust norm 剔除，白写一次还闪删除
  reminders.value.todo.items.push({ id: newRemindId('t'), text: '', done: false, doneAt: 0 });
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
  toolClipboardEnabled: boolean;
  toolTaskDispatchEnabled: boolean;
  asrBaseUrl: string;
  asrModel: string;
  apiKeySet: boolean;
  asrApiKeySet: boolean;
  ttsApiKeySet: boolean;
  legacyApiKeyAvailable: boolean;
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
const llmAsrApiKeySet = ref(false);
const llmTtsApiKeySet = ref(false);
const legacyApiKeyAvailable = ref(false);
const ttsBaseUrl = ref('');
const ttsEnabled = ref(false);
const ttsModel = ref('tts-1');
const ttsVoice = ref('alloy');
const ttsSpeed = ref(1.0);
const llmToolsEnabled = ref(true);
const llmToolClipboardEnabled = ref(false);
const llmToolTaskDispatchEnabled = ref(false);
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
  void invoke('update_global_prefs', { patch: { uiTheme: t } }).catch((e) => {
    toast(`主题保存失败：${e}`, 'error');
  });
}

function setAsrEngine(e: 'cloud' | 'local'): void {
  asrEngine.value = e;
  void invoke('update_global_prefs', { patch: { asrEngine: e } }).catch((err) => {
    toast(`识别引擎保存失败：${err}`, 'error');
  });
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
watch(llmBaseUrl, () => { llmApiKey.value = ''; }, { flush: 'sync' });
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
  presetsSavedJson = JSON.stringify(presetRows.value);
}

/** 预设缓冲是否有未保存改动：pets-changed 等刷新不得整表覆盖用户正在编辑的内容 */
let presetsSavedJson = '[]';
function presetsDirty(): boolean {
  return JSON.stringify(presetRows.value) !== presetsSavedJson;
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
/** 当前消费的生成代次（chat-start 带入；旧流事件靠它丢弃） */
const histRunId = ref<number | null>(null);
/** 本页刚发出一条消息、还没等到它的 start（chatStream 据此放行后端自动新建的会话） */
let histAwaitingStart = false;
/** 等在途 start 的是本页自己发的消息：start 到达时用户消息已补过，不能再补一遍 */
let histPendingOwnSend = false;
/** 发送序号：新建对话后再发时两条 chat_send 都可能在途，收尾兜底只允许最新那条做 */
let histSendSeq = 0;
const histEntries = ref<HistEntry[]>([]);

/** 只刷新左侧会话列表，不动当前打开的会话与消息（流式 start 时用） */
async function refreshHistSessionList(): Promise<void> {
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

async function loadHistSessions(): Promise<void> {
  histSessionId.value = null;
  histRunId.value = null;
  histAwaitingStart = false;
  histPendingOwnSend = false;
  histEntries.value = [];
  await refreshHistSessionList();
}

async function openHistSession(id: number): Promise<void> {
  // 切到别的会话：旧流可能还在后台跑，不能让它把新页面的输入框永久锁死
  if (id !== histSessionId.value) {
    histStreaming.value = false;
    histRunId.value = null;
    histAwaitingStart = false;
  }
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
  // 确认框里写桌宠的名字而不是内部 id（pet-1 这种）
  const pet = pets.value.find((p) => p.id === histPetId.value);
  const name = pet ? petLabel(pet) : histPetId.value;
  const ok = await confirm(`清空「${name}」的全部对话记录？此操作不可恢复。`, { title: '清空对话记录' });
  if (!ok) return;
  try {
    await invoke('chat_clear_history', { petId: histPetId.value });
    await loadHistSessions();
    toast('对话记录已清空');
  } catch (e) {
    toast(`清空失败：${e}`, 'error');
  }
}

async function openHistoryView(): Promise<void> {
  if (editing.value) {
    if (!(await confirmLeaveEditor())) return;
    editing.value = null;
  }
  view.value = 'history';
  if (!histPetId.value) histPetId.value = pets.value[0]?.id ?? '';
  void loadHistSessions().then(() => {
    // 打开即选中最新会话：进来就能看到完整对话链（不用再点一下）
    const latest = histSessions.value[0];
    if (latest && histSessionId.value === null) void openHistSession(latest.id);
  });
}

function onHistPetChange(): void {
  // 换桌宠同理：旧桌宠的 done 会被 chatStream 按 petId 过滤掉，本地状态必须自己复位
  histStreaming.value = false;
  histRunId.value = null;
  histAwaitingStart = false;
  histPendingOwnSend = false;
  void loadHistSessions().then(() => {
    const latest = histSessions.value[0];
    if (latest) void openHistSession(latest.id);
  });
}

async function stopHistStream(): Promise<void> {
  if (!histPetId.value) return;
  histAwaitingStart = false;
  histPendingOwnSend = false;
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
  if (!text || !histPetId.value || histStreaming.value || histChatIssue.value) return;
  histDraft.value = '';
  histEntries.value.push({ id: -Date.now(), kind: 'user', text });
  histEntries.value.push({ id: -Date.now() - 1, kind: 'assistant', text: '', streaming: true });
  histStreaming.value = true;
  // 先清空旧代次：停止后立刻重发时，旧流迟到的 done 不能收口新消息
  histRunId.value = null;
  histScrollBottom();
  // await 前快照：解析人设期间用户可能切宠/切会话，发送目标不能跟着漂移
  const petId = histPetId.value;
  const sessionId = histSessionId.value;
  const persona = await resolvePersona(histPet(), settingsPresets.value);
  const nowLocal = new Date().toLocaleString('zh-CN', { hour12: false });
  histAwaitingStart = true;
  histPendingOwnSend = true;
  const seq = ++histSendSeq;
  try {
    await invoke('chat_send', {
      args: { petId, sessionId, text, persona: persona ?? null, nowLocal },
    });
    // 命令在整轮流结束后才返回；正常情况下 done/error 先于它到达并已复位。
    // 返回时仍在流式态 = 终态事件没送达：兜底复位，否则输入框永久锁死。
    // 只认最新一次发送（上一条 chat_send 的返回不能复位新流）
    if (seq === histSendSeq && histStreaming.value) {
      // 已流出的部分文字也算「有回复」：先看流式占位里有没有内容，再收口
      const hadText = histEntries.value.some((m) => m.kind === 'assistant' && m.streaming && m.text.trim());
      histFinalizeStreaming();
      histAwaitingStart = false;
      histPendingOwnSend = false;
      if (!hadText) {
        histEntries.value.push({ id: -Date.now() - 2, kind: 'sys', text: '没有收到回复，请重试' });
        histScrollBottom();
      }
    }
  } catch (e) {
    if (seq !== histSendSeq || petId !== histPetId.value) return;
    if (!histDraft.value) histDraft.value = text;
    histAwaitingStart = false;
    histPendingOwnSend = false;
    histFinalizeStreaming();
    histEntries.value.push({ id: -Date.now() - 2, kind: 'sys', text: `发送失败：${e}` });
    histScrollBottom();
  }
}

const histChatIssue = computed(() => chatSetupIssue({
  enabled: llmEnabled.value, baseUrl: llmBaseUrl.value, model: llmModel.value, apiKeySet: llmApiKeySet.value,
}, histPet()?.chatEnabled ?? false));

async function openHistSetup(): Promise<void> {
  if (llmEnabled.value && llmBaseUrl.value && llmModel.value && llmApiKeySet.value && histPetId.value) {
    await selectPet(histPetId.value);
    await nextTick();
    jumpToGroup('p-inter');
  } else {
    await showSettingsSection('g-ai');
  }
}

function newHistConversation(): void {
  // 新建对话视为放弃当前生成：真正取消后台流，避免下一条消息撞上 busy
  if (histStreaming.value) void stopHistStream();
  histAwaitingStart = false;
  histPendingOwnSend = false;
  histStreaming.value = false;
  histRunId.value = null;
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
    {
      petId: () => histPetId.value,
      sessionId: () => histSessionId.value,
      runId: () => histRunId.value,
      awaitingStart: () => histAwaitingStart,
    },
    {
      start: (p) => {
        // 自己发出的那条：用户消息已补过，不能再补一遍（只需确保流式占位存在）
        const own = histPendingOwnSend;
        histPendingOwnSend = false;
        histRunId.value = p.runId;
        histSessionId.value = p.sessionId;
        histAwaitingStart = false;
        if (!histStreaming.value) {
          if (!own) histEntries.value.push({ id: -Date.now(), kind: 'user', text: p.userText });
          histEntries.value.push({ id: -Date.now() - 1, kind: 'assistant', text: '', streaming: true });
          histStreaming.value = true;
          histScrollBottom();
        }
        // 只刷新左侧列表：不能清掉刚发出去的消息（loadHistSessions 会清空当前会话）
        void refreshHistSessionList();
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
        // chatStream 已按 runId 丢弃旧流；这里只处理本代次收尾并复位本地状态
        histStreaming.value = false;
        histAwaitingStart = false;
        histPendingOwnSend = false;
        if (p.sessionId !== histSessionId.value) return;
        histFinalizeStreaming(p.content);
        if (p.cancelled) {
          histEntries.value.push({ id: -Date.now() - Math.random(), kind: 'sys', text: '（已停止）' });
        }
        histScrollBottom();
      },
      error: (p) => {
        histAwaitingStart = false;
        histPendingOwnSend = false;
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
  if (!commitAllowed()) return;
  try {
    const sent = presetRows.value.length;
    const saved = await invoke<AiPreset[]>('update_ai_presets', { presets: presetRows.value });
    fillPresets(saved);
    // 后端会丢掉 prompt 为空的行和 id 重复的行：提示一声，别让刚建的卡片悄悄消失
    const dropped = sent - saved.length;
    if (dropped > 0) {
      toast(`已保存 ${saved.length} 条；另有 ${dropped} 条没填提示词或 id 重复，未保存`, 'error');
    } else {
      toast('人设预设已保存');
    }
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
  profilesSavedJson = JSON.stringify(profiles);
}

let profilesSavedJson = '[]';
function profilesDirty(): boolean {
  return JSON.stringify(llmProfiles.value) !== profilesSavedJson;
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
  if (!commitAllowed()) return;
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
  // 等结果再提示：失败时 patchLlm 已弹「设置失败」，不能再叠一句「已切换」
  if (await patchLlm({ baseUrl: p.baseUrl, model: p.model })) toast(`已切换到「${p.name}」`);
}

async function removeProfile(id: string): Promise<void> {
  if (!commitAllowed()) return;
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
    ttsBaseUrl.value = v.ttsBaseUrl;
    ttsEnabled.value = v.ttsEnabled;
    ttsModel.value = v.ttsModel;
    ttsVoice.value = v.ttsVoice;
    ttsSpeed.value = v.ttsSpeed;
    llmAmbient.value = v.llmAmbient;
    llmToolsEnabled.value = v.toolsEnabled;
    llmToolClipboardEnabled.value = v.toolClipboardEnabled;
    llmToolTaskDispatchEnabled.value = v.toolTaskDispatchEnabled;
    void refreshAsrLocal();
    llmAsrModel.value = v.asrModel;
    llmAsrBaseUrl.value = v.asrBaseUrl;
    applyCredentialState(v);
  } catch {
    // 浏览器预览无后端：保持默认
  }
}

function sourceOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '';
  }
}

function applyCredentialState(view: LlmPrefsViewTs): void {
  const matches = (form: string, stored: string) => sourceOf(form) === sourceOf(stored);
  llmApiKeySet.value = matches(llmBaseUrl.value, view.baseUrl) && view.apiKeySet;
  llmAsrApiKeySet.value = matches(llmAsrBaseUrl.value || llmBaseUrl.value, view.asrBaseUrl || view.baseUrl) && view.asrApiKeySet;
  llmTtsApiKeySet.value = matches(ttsBaseUrl.value || llmBaseUrl.value, view.ttsBaseUrl || view.baseUrl) && view.ttsApiKeySet;
  legacyApiKeyAvailable.value = view.legacyApiKeyAvailable;
}

/** 返回是否写入成功：调用方据此决定要不要提示成功 */
async function patchLlm(patch: Record<string, unknown>): Promise<boolean> {
  try {
    const v = await invoke<LlmPrefsViewTs>('update_llm_prefs', { patch });
    applyCredentialState(v);
    return true;
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
    return false;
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

async function setServiceKey(service: 'chat' | 'asr' | 'tts', key: string | null): Promise<boolean> {
  const baseUrl = service === 'asr' ? llmAsrBaseUrl.value || llmBaseUrl.value
    : service === 'tts' ? ttsBaseUrl.value || llmBaseUrl.value : llmBaseUrl.value;
  try {
    const view = await invoke<LlmPrefsViewTs>('set_llm_api_key', { service, baseUrl, key });
    applyCredentialState(view);
    toast(key ? 'API key 已保存' : 'API key 已清除');
    return true;
  } catch (e) {
    toast(`API key 操作失败：${e}`, 'error');
    return false;
  }
}

async function saveApiKey(): Promise<void> {
  const key = llmApiKey.value.trim();
  if (key && await setServiceKey('chat', key)) llmApiKey.value = '';
}

async function clearApiKey(): Promise<void> {
  if (await setServiceKey('chat', null)) llmApiKey.value = '';
}

async function migrateApiKey(): Promise<void> {
  try {
    const view = await invoke<LlmPrefsViewTs>('migrate_llm_api_key', { baseUrl: llmBaseUrl.value });
    applyCredentialState(view);
    toast('旧 API key 已关联到当前地址');
  } catch (e) {
    toast(`无法关联旧 API key：${e}`, 'error');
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

/** 桌宠显示名：自定义名优先，缺省回退「皮肤名 · 序号」；空值回退「它」（列表可能瞬时为空） */
function petLabel(pet: PetInfo | null | undefined): string {
  if (!pet) return '它';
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
/** 网关启动失败的原因（端口被占用等）；空串 = 正常运行或未启用。Rust 经 agent-gateway-status 广播 */
const gatewayError = ref('');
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
  // 令牌存在系统凭据管理器，不在 get_settings 的返回里
  agentToken.value = '';
  void invoke<string>('agent_notify_token').then((t) => {
    agentToken.value = t;
  });
  fillAgentRows(s.agents);
}

/** agent 行缓冲单独回填：通知开关/端口是即时生效字段，不受行缓冲脏保护影响 */
function fillAgentRows(agents: AgentProfile[]): void {
  agentRows.value = agents.map((a) => ({
    id: a.id,
    name: a.name,
    command: a.command,
    argsText: a.args.join('\n'),
  }));
  agentsSavedJson = JSON.stringify(agentRows.value);
}

let agentsSavedJson = '[]';
function agentsDirty(): boolean {
  return JSON.stringify(agentRows.value) !== agentsSavedJson;
}

/** 返回是否成功：调用方据此决定提示语（以前失败后也会提示「已重新生成」） */
async function patchAgentNotify(patch: Record<string, unknown>): Promise<boolean> {
  try {
    const v = await invoke<{ notify: { enabled: boolean; port: number; token: string } }>(
      'update_agent_notify',
      { patch },
    );
    agentNotifyEnabled.value = v.notify.enabled;
    agentPort.value = v.notify.port;
    agentToken.value = v.notify.token;
    return true;
  } catch (e) {
    toast(`设置失败：${e}`, 'error');
    return false;
  }
}

function onAgentPortChange(): void {
  const p = Math.round(Number(agentPort.value));
  agentPort.value = Number.isFinite(p) ? Math.min(65535, Math.max(1024, p)) : 7422;
  void patchAgentNotify({ port: agentPort.value });
}

async function regenToken(): Promise<void> {
  // 旧令牌立即失效：已经配好 MCP/hooks 的 agent 都要改令牌，先确认
  const ok = await confirm('重新生成后旧令牌立即失效，已经配置好的 agent 需要更新令牌。确定重新生成？', {
    title: '重新生成令牌',
    kind: 'warning',
    okLabel: '重新生成',
    cancelLabel: '取消',
  });
  if (!ok) return;
  if (await patchAgentNotify({ regenerateToken: true })) toast('令牌已重新生成（旧令牌立即失效）');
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
  if (!commitAllowed()) return;
  try {
    const sent = agentRows.value.map((r) => ({
      id: r.id.trim(),
      name: r.name.trim(),
      command: r.command.trim(),
      args: r.argsText
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean),
    }));
    const cleaned = await invoke<AgentProfile[]>('update_agents', { agents: sent });
    fillAgentRows(cleaned);
    // 后端会丢掉没填 id/命令的行和 id 重复的行：不能还提示「已保存」让它们悄悄消失
    const dropped = sent.length - cleaned.length;
    if (dropped > 0) {
      toast(`已保存 ${cleaned.length} 条；另有 ${dropped} 条没填 id/命令或 id 重复，未保存`, 'error');
    } else {
      toast('agent 配置已保存');
    }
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
    beatAction.value = p.beatAction;
    beatStyle.value = p.beatStyle;
    void refreshBeatActions();
    followEnabled.value = p.followEnabled;
    groundEnabled.value = p.groundEnabled;
    chatEnabled.value = p.chatEnabled;
    personaPreset.value = p.personaPreset ?? '';
    roamEnabled.value = p.roamEnabled;
    walkFreq.value = p.walkFreq;
    walkSpeed.value = Math.round(p.walkSpeed);
  }
}

async function selectPet(id: string): Promise<void> {
  if (!pets.value.some((p) => p.id === id)) return;
  if (editing.value) {
    if (!(await confirmLeaveEditor())) return;
    editing.value = null;
  }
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
async function openPacks(target?: string): Promise<void> {
  if (editing.value) {
    if (!(await confirmLeaveEditor())) return;
    editing.value = null;
  }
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
    // 读取失败时保留当前界面状态并明确提示，而不是把桌宠列表刷成"默认配置"（空列表）。
    // 同时进入写保护：界面上还是默认值，整份替换类保存会把真实数据盖掉。
    // 持续失败时只提示一次（每 3s 重试一次，成功即解除）
    const first = !settingsLoadFailed;
    settingsLoadFailed = true;
    if (first) toast(`读取设置失败：${e}`, 'error');
    scheduleSettingsRetry();
    return;
  }
  // 读成功：撤掉在途的重试，避免多一次无谓的全量刷新
  if (settingsRetryTimer !== null) {
    window.clearTimeout(settingsRetryTimer);
    settingsRetryTimer = null;
  }
  settingsLoadFailed = false;
  pets.value = s.pets;
  if (!savedReminders) await refreshReminderSnapshot();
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
  // 带"保存"按钮的编辑缓冲只在无未保存改动时回填，
  // 否则添加桌宠/保存皮肤等操作会把用户正在编辑的预设/agent/配置整表冲掉
  if (agentsDirty()) {
    agentNotifyEnabled.value = s.agentNotify.enabled;
    agentPort.value = s.agentNotify.port;
  } else {
    fillAgentForm(s);
  }
  if (!presetsDirty()) fillPresets(s.aiPresets);
  settingsPresets.value = s.aiPresets;
  quietMode.value = s.quietMode;
  if (!profilesDirty()) fillLlmProfiles(s.llmProfiles);
  void refreshLlm();
  if (!pets.value.some((p) => p.id === selectedId.value)) {
    selectedId.value = pets.value[0]?.id ?? '';
  }
  if (!pets.value.some((p) => p.id === packsTargetId.value)) {
    packsTargetId.value = selectedId.value || pets.value[0]?.id || '';
  }
  // 对话记录页选中的桌宠被移除：回收选择并清视图，否则占位文案/发送目标指向不存在的宠
  if (!pets.value.some((p) => p.id === histPetId.value)) {
    histPetId.value = pets.value[0]?.id ?? '';
    histSessionId.value = null;
    histRunId.value = null;
    histStreaming.value = false;
    histEntries.value = [];
    void refreshHistSessionList();
  }
  syncForm();
  syncRangeFills();
}

// ---------- 设置窗自身尺寸持久化（resize/move 去抖保存；位置字段保留，当前不恢复） ----------
let geoSaveTimer: number | null = null;
async function persistWindowGeo(): Promise<void> {
  try {
    const win = getCurrentWindow();
    // 最小化时 Windows 会报 -32000 坐标 + 158×26 尺寸；写回去会覆盖用户真正的大小
    if (await win.isMinimized()) return;
    const [pos, size, sf] = await Promise.all([win.outerPosition(), win.outerSize(), win.scaleFactor()]);
    const width = Math.round(size.width / sf);
    const height = Math.round(size.height / sf);
    // 与 Rust 侧 min_inner_size 对齐：异常几何一律不落盘
    if (width < 620 || height < 540) return;
    await invoke('save_settings_window', {
      x: pos.x,
      y: pos.y,
      width,
      height,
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
  el?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
}

async function showSettingsSection(id: string): Promise<void> {
  await setView('global');
  if (view.value !== 'global') return;
  await nextTick();
  jumpToGroup(id);
}

async function consumeSettingsFocus(): Promise<void> {
  const focus = await invoke<string | null>('take_settings_focus');
  if (focus === 'today') await setView('today');
  else if (focus?.startsWith('p-inter:')) {
    await selectPet(focus.slice('p-inter:'.length));
    await nextTick();
    jumpToGroup('p-inter');
  }
  else if (focus?.startsWith('g-')) await showSettingsSection(focus);
  else if (focus) await selectPet(focus);
}

function setupGroupSpy(): void {
  groupObserver?.disconnect();
  // 切换面板会重新挂载整组滑杆：新元素的填充比例默认 50%，按当前值重算一遍
  // （拖动时有 input 监听同步，只有挂载这一下没人管）
  syncRangeFills();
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

/** 离开带分组导航的面板时断开 scrollspy */
function clearGroupSpy(): void {
  groupObserver?.disconnect();
  activeGroup.value = '';
}

/** 设置窗卸载时的清理（父外壳 onUnmounted 调用） */
export function disposeSettings(): void {
  groupObserver?.disconnect();
  if (geoSaveTimer !== null) window.clearTimeout(geoSaveTimer);
}

/** 设置窗挂载后的初始化：读数据、挂 scrollspy / 聊天流 / 窗口事件 / 跨窗事件 */
export async function initSettingsWindow(): Promise<void> {
  await refresh();
  // 钩子可能已在应用启动时拉起，这里同步一次状态供全局页提示
  await refreshTypingStatus();
  // 默认视图（pet）不经过 watch(view)：挂载后手动挂一次 scrollspy
  void nextTick(() => setupGroupSpy());
  registerHistChatListeners();
  // 设置窗尺寸/位置持久化（去抖保存）
  try {
    const w = getCurrentWindow();
    void w.onResized(() => scheduleGeoSave());
    void w.onMoved(() => scheduleGeoSave());
    // 关窗时立即保存一次（防抖动窗口来不及写）
    void w.onCloseRequested(async (ev) => {
      if (closeApproved) return;
      ev.preventDefault();
      if (closePending) return;
      closePending = true;
      try {
        if (geoSaveTimer !== null) window.clearTimeout(geoSaveTimer);
        // 失焦提交最后一个表单字段，等提醒写入队列排空后再销毁窗口。
        (document.activeElement as HTMLElement | null)?.blur?.();
        if (!(await confirmClose())) return;
        while (remindSaveTask) await remindSaveTask;
        await persistWindowGeo();
        closeApproved = true;
        await w.close();
      } catch (e) {
        closeApproved = false;
        toast(`关闭设置失败：${e}`, 'error');
      } finally {
        closePending = false;
      }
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
    await listen('settings-focus', () => void consumeSettingsFocus().catch(() => {}));
    await consumeSettingsFocus();
  } catch {
    // 旧后端/浏览器调试时忽略
  }
  // 自定义 LLM 配置变更（本窗保存后由 Rust 广播；多窗一致）
  void listen<LlmProfile[]>('llm-profiles-changed', (e) => {
    if (!profilesDirty()) fillLlmProfiles(e.payload);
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
  // 下载完成/删除（Rust 落定后广播）：重开设置窗时下载早已开始，只靠下载命令的返回值收尾的话，
  // 进度会永远停在 100%
  void listen<{ installed: boolean }>('asr-local-changed', () => {
    void refreshAsrLocal();
  });
  // 后端改了提醒（聊天工具新建、一次性闹钟触发后关闭、循环倒计时推进起点）：同步本地副本
  await listen<ReminderSnapshot>('reminders-changed', (e) => onRemindersChanged(e.payload));
  void refreshReminderSnapshot();
  void listen<QuietMode>('quiet-mode-changed', (e) => { quietMode.value = e.payload; });
  // 网关真实状态：绑定失败（端口被占用等）时设置页要能看见，而不是显示「已开启」却全部不通
  gatewayError.value = (await invoke<string | null>('agent_gateway_status').catch(() => null)) ?? '';
  void listen<{ running: boolean; error: string | null }>('agent-gateway-status', (e) => {
    gatewayError.value = e.payload.running ? '' : (e.payload.error ?? '网关未能启动');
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
  // 托盘"显示/隐藏全部"或单宠可见性切换：Rust 主动广播，不再每 5s 轮询
  void listen('pet-visibility-changed', () => void refreshOnline());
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
}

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
    // 回滚：数据没变而控件停在改动后的值，按已存数据把表单重置回去
    if (id === selectedId.value) syncForm();
    return null;
  }
}

/** 更新当前表单对应的桌宠 */
function updateSelected(patch: Record<string, unknown>): Promise<PetInfo | null> {
  const p = selectedPet.value;
  return p ? updatePet(p.id, patch) : Promise.resolve(null);
}

// 以下带成功提示的开关都等写入结果再提示：先提示后写入的话，
// 失败时会同时弹「已调整」和「设置失败」，控件还停在没生效的值上

async function onScaleChange(): Promise<void> {
  const updated = await updateSelected({ scale: scalePercent.value / 100 });
  if (updated) toast(`「${petLabel(updated)}」大小已调整为 ${Math.round((updated.scale ?? 1) * 100)}%`);
}

async function onLockChange(): Promise<void> {
  const updated = await updateSelected({ lockPosition: lockPosition.value });
  if (updated) toast(updated.lockPosition ? '已锁定位置（无法拖动桌宠）' : '已解锁位置');
}

/** 左栏卡片上的快捷开关 */
async function onCardToggle(pet: PetInfo, field: 'lock' | 'sound' | 'bubble'): Promise<void> {
  const patch =
    field === 'lock'
      ? { lockPosition: !pet.lockPosition }
      : field === 'sound'
        ? { soundEnabled: !pet.soundEnabled }
        : { bubbleEnabled: !pet.bubbleEnabled };
  const updated = await updatePet(pet.id, patch);
  if (updated && field === 'lock') {
    toast(updated.lockPosition ? `「${petLabel(updated)}」已锁定位置` : `「${petLabel(updated)}」已解锁位置`);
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

async function onFreqChange(freq: WalkFreq): Promise<void> {
  if (walkFreq.value === freq || !roamEnabled.value) return;
  walkFreq.value = freq;
  const updated = await updateSelected({ walkFreq: freq });
  if (updated) toast(`走动频率：${FREQ_TEXT[freq]}`);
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

async function onAmbientChange(): Promise<void> {
  const updated = await updateSelected({ ambientEnabled: ambientEnabled.value });
  if (!updated) return;
  toast(
    updated.ambientEnabled
      ? '已开启待机闲聊：空闲时桌宠会自己说说话'
      : '已关闭待机闲聊',
  );
}

async function onFlingChange(): Promise<void> {
  const updated = await updateSelected({ flingEnabled: flingEnabled.value });
  if (updated) toast(updated.flingEnabled ? '已开启拖拽抛掷：甩出去会惯性滑行' : '已关闭拖拽抛掷');
}

function onGazeChange(): void {
  void updateSelected({ gazeEnabled: gazeEnabled.value });
}

function onMusicChange(): void {
  void updateSelected({ musicEnabled: musicEnabled.value });
}

function onBeatActionChange(): void {
  void updateSelected({ beatAction: beatAction.value });
}

function onBeatStyleChange(): void {
  void updateSelected({ beatStyle: beatStyle.value });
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
  // 等 Rust 侧装完钩子再取状态：安装失败要能在设置页看见，而不是"开了没反应"
  await updateSelected({ typingEnabled: typingEnabled.value });
  await refreshTypingStatus();
}

/** 读取全局键盘钩子状态：2 = 安装失败（typing::STATUS_ERROR） */
async function refreshTypingStatus(): Promise<void> {
  try {
    const st = await invoke<number>('typing_status');
    typingError.value =
      st === 2 ? '全局键盘钩子安装失败（可能被杀毒软件拦截，或系统策略禁止低级键盘监听）' : null;
  } catch {
    typingError.value = null;
  }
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

/** 关闭添加弹窗；模板里不直接给导入的 ref 赋值 */
function closeAddDialog(): void {
  addOpen.value = false;
}

/** 添加弹窗里选中皮肤（模板点击用） */
function pickAddId(id: string): void {
  addPickId.value = id;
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
    toast(`已添加「${petLabel(pet)}」，可在右侧调整设置或更换皮肤`);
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
    const ok = await confirm(`确定删除皮肤包「${p.name}」？文件会从磁盘永久删除，正在使用它的桌宠将失去这个皮肤。`, {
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

/** 精灵图帧数上限（选择框与整窗拖拽共用；GIF 抽帧同上限） */
const MAX_FRAMES = 64;

/** 从文件路径导入图片帧（png 多张 = 动画、单张 = 静态）或 GIF（自动抽帧）。
 *  帧数上限在这里统一把关：以前只有选择框入口检查，整窗拖拽几百张 PNG 会全部读进内存 */
async function importFramesFromPaths(list: string[], gif = false): Promise<void> {
  if (!list.length) return;
  try {
    if (list.length > MAX_FRAMES) throw new Error(`最多 ${MAX_FRAMES} 帧`);
    const frames: ImageBitmap[] = [];
    for (const f of list) {
      const b64 = await invoke<string>('read_file_base64', { path: f });
      const bytes = base64ToBytes(b64);
      if (gif) frames.push(...(await decodeGifFrames(bytes)));
      else frames.push(await bitmapFromBytes(bytes, 'image/png'));
      if (frames.length > MAX_FRAMES) throw new Error(`最多 ${MAX_FRAMES} 帧`);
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
  if (list.length > MAX_FRAMES) {
    toast(`最多 ${MAX_FRAMES} 帧`, 'error');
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

/** 设置窗口共享状态与动作（单窗口模块级单例；面板解构使用） */
export const settingsStore = {
  view, settingsWin, minimizeWindow, closeWindow, packs, thumbs, busy, editing, editorDirty,
  confirmLeaveEditor, packQuery, packSort,
  importProgress, dropActive, visiblePacks, importPct, expandedPackId, packDetails, pets, selectedId,
  addOpen, addPickId, addDlgEl, packsTargetId, onlineIds, onlineKnown, scalePercent, lockPosition,
  alwaysOnTop, soundEnabled, bubbleEnabled, ambientEnabled, flingEnabled, gazeEnabled, typingEnabled,
  musicEnabled, beatAction, onBeatActionChange, beatActionOptions, beatStyle, onBeatStyleChange,
  reactSense, hotkeyError, reminders, notice, noticeUnread, applyNotice, markNoticeSeen,
  DAY_LABELS, queueRemindSave, addAlarm, removeAlarm, toggleAlarmDay, onAlarmMode, onAlarmToggle,
  addPillTime, setPillTime, removePillTime, addTodo, onTodoItemChange, testRemind, chatEnabled, followEnabled, groundEnabled,
  roamEnabled, walkFreq, walkSpeed, personaPreset, volumePercent, sfxEnabled, bubbleSeconds, gravity,
  bouncePercent, flingMinSpeed, ambientIntervalSec, autoStart, LLM_PROVIDERS, llmEnabled, llmBaseUrl,
  apiUrlEl, llmModel, llmTemperature, llmHistoryRounds, llmApiKeySet, llmApiKey, ttsEnabled, ttsModel,
  ttsVoice, ttsSpeed, llmToolsEnabled, llmToolClipboardEnabled, llmToolTaskDispatchEnabled, llmAmbient, asrEngine, asrLocal,
  asrDownloading, asrDownloadPct, uiTheme, setUiThemePref, setAsrEngine, refreshAsrLocal,
  downloadLocalModel, deleteLocalModel, llmAsrModel, llmAsrBaseUrl, llmTesting, llmTestMsg, llmTestOk,
  presetRows, PRESET_LANGS, fillPresets, addPreset, removePreset, histPetId, histSessions,
  histSessionId, histEntries, loadHistSessions, openHistSession, deleteHistSession, clearHistAll,
  openHistoryView, onHistPetChange, stopHistStream, formatTime, histDraft, histStreaming, histChainEl,
  settingsPresets, histScrollBottom, histPet, histAppendStreaming, histFinalizeStreaming,
  sendHistMessage, newHistConversation, onHistKeydown, registerHistChatListeners, savePresets,
  llmProviderKey, currentSignup, openSignup, llmProfiles, newProfileName, profileNameEl,
  fillLlmProfiles, saveCurrentProfile, applyProfile, removeProfile, llmModels, llmModelsBusy,
  fetchModels, refreshLlm, patchLlm, onLlmToggle, applyProvider, saveApiKey, clearApiKey, onLlmTest,
  llmAsrApiKeySet, llmTtsApiKeySet, ttsBaseUrl, legacyApiKeyAvailable, migrateApiKey, setServiceKey,
  FREQ_TEXT, speedLabel, selectedPet, targetPet, targetPackId, targetPackName, packOf, petLabel,
  thumbFor, isOnline, refreshOnline, selectedLabel, agentNotifyEnabled, agentPort, agentToken, gatewayError,
  agentRows, mcpUrl, mcpAddCommand, claudeHooksJson, fillAgentForm, patchAgentNotify,
  onAgentPortChange, regenToken, copyText, saveAgents, addAgent, removeAgent, syncForm, selectPet,
  syncRangeFills, openPacks, refreshPets, geoSaveTimer, persistWindowGeo, scheduleGeoSave, globalNav,
  petNav, activeGroup, DRAWERS_KEY, drawers, readDrawers, drawerOpen, toggleDrawer, groupObserver,
  jumpToGroup, setupGroupSpy, clearGroupSpy, disposeSettings, initSettingsWindow, refresh, updatePet, updateSelected,
  showSettingsSection,
  setTodoDone, createTodayTodo, histChatIssue, openHistSetup,
  quietMode, setQuietMode, chatWithPet,
  onScaleChange, onLockChange, onCardToggle, nameDialog, nameInput, askName, settleName, renamePet,
  onTopChange, onRoamChange, onFreqChange, onWalkSpeedChange, onSoundChange, onBubbleChange,
  onAmbientChange, onFlingChange, onGazeChange, onMusicChange, onReactSenseChange, typingPrivacyAcked,
  onTypingChange, onChatEnabledChange, onFollowChange, onGroundChange, onResetPosition,
  typingError, refreshTypingStatus,
  onAutoStartChange, onVolumeChange, onSfxChange, onBubbleSecChange, onAmbientIntervalChange,
  onGravityChange, onBounceChange, onFlingMinChange, packUsage, openAddDialog, confirmAdd,
  gotoPacksFromAdd, duplicateSelected, removeSelected, activate, importZip, importFolder, importOne,
  importDropped, editManifest, reloadPack, onEditorSaved, remove, renamePack, openPackFolder,
  toggleDetails, exportPack, createFromFrames, importFramesFromPaths, importImages, importGif,
  setView, closeAddDialog, pickAddId,
};
