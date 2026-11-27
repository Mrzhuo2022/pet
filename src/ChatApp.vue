<script setup lang="ts">
/**
 * 聊天窗口（阶段 3）：与桌宠的 AI 对话。
 * - 消息事实源在 Rust（SQLite），本窗口按事件增量渲染：chat-start/delta/done/error
 * - 流式期间纯文本渲染（性能），完成后 marked + DOMPurify 渲染 markdown
 * - 皮肤包 persona 由本窗口从 manifest 提供（换皮肤 = 换性格）
 * - 桌宠动画/口型/气泡联动由 PetApp 消费同一组事件，窗口间无直接通信
 */
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { confirm } from '@tauri-apps/plugin-dialog';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import {
  loadSettings,
  type AgentProfile,
  type AiPreset,
  type PetInfo,
} from './pet/petpack';
import { parseToolLog, toolArgsSummary, toolLabel } from './pet/chatLog';
import { subscribeChatStream } from './pet/chatStream';
import { invalidatePersonaCache, resolvePersona } from './pet/chatPersona';
import { chatSetupIssue, type ChatSetup } from './pet/chatSetup';
import { mergeTaskHistory } from './pet/taskHistory';
import { createVoiceInput } from './pet/voiceInput';
import { IcBot, IcChat, IcClipboard, IcClock, IcGear, IcGlobe, IcHistory, IcMic, IcPlus, IcStop, IcTool } from './ui/icons';

marked.use({ gfm: true, breaks: true });

interface ChatSessionTs {
  id: number;
  petId: string;
  title: string;
  updatedAt: number;
}
interface ChatMsgTs {
  id: number;
  sessionId: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  ts: number;
}
/** 工具卡片（agent 工具轮；实时来自 chat-tool-start/tool 事件，历史来自 system 行解析） */
interface ToolCard {
  name: string;
  args: string;
  result: string;
  /** 调用中（chat-tool-start 插入，chat-tool 按 idx 对位收口） */
  pending?: boolean;
  /** 轮内调用序号（chat-tool-start/tool 事件对位） */
  idx?: number;
  /** 执行成败（成功绿色/失败红色；历史旧记录 undefined → 按成功） */
  ok?: boolean;
  /** 点击展开完整参数与结果 */
  expand?: boolean;
}
/** 本地渲染消息（流式占位 id = -1） */
interface RenderMsg {
  id: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  streaming?: boolean;
  error?: boolean;
  tool?: ToolCard;
}

const chatWin = (() => {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
})();

const pets = ref<PetInfo[]>([]);
/** AI 人设预设（设置里自定义；桌宠 personaPreset 引用） */
const aiPresets = ref<AiPreset[]>([]);
const currentPetId = ref('');
const sessions = ref<ChatSessionTs[]>([]);
const currentSessionId = ref<number | null>(null);
/** 当前消费的生成代次（chat-start 带入；旧流 done 靠它丢弃） */
const currentRunId = ref<number | null>(null);
/** 各会话仍在跑的生成代次：切走再切回时恢复，让 delta/done 能通过过滤续接；
 *  done/error 到达即删（含切走期间完成的，由不受视图 scope 限制的原始监听清理） */
const runBySession = new Map<number, number | null>();
/** 本窗刚发出一条消息、还没等到它的 start（chatStream 据此放行后端自动新建的会话） */
let awaitingStart = false;
/** 等在途 start 的是本窗自己发的消息：start 到达时用户气泡已补过，不能再补一遍 */
let pendingOwnSend = false;
/** 发送序号：停止后立刻重发时两条 chat_send 都在途，收尾兜底只允许最新那条做 */
let sendSeq = 0;
const messages = ref<RenderMsg[]>([]);
/** 本地占位消息 id：唯一负数（多轮工具会留下多个占位，重复 id 会撞 v-for key） */
let localIdSeq = 0;
function nextLocalId(): number {
  localIdSeq += 1;
  return -(Date.now() + localIdSeq);
}

// ---------- 连续工具卡聚合（信息密度）：≥3 张连续卡默认折成一行摘要，点击就地展开为逐卡 ----------
type ChatRow = { kind: 'msg'; m: RenderMsg } | { kind: 'tools'; items: RenderMsg[] };
const TOOL_GROUP_MIN = 3;
/** 已展开的聚合组（组内首条消息 id 为 key）；折叠/展开由 chatRows 直接计算， reactive Set 只存开关 */
const toolGroupsOpen = reactive(new Set<number>());
const chatRows = computed<ChatRow[]>(() => {
  const rows: ChatRow[] = [];
  let run: RenderMsg[] = [];
  const flush = (): void => {
    if (run.length >= TOOL_GROUP_MIN && !toolGroupsOpen.has(run[0]!.id)) {
      rows.push({ kind: 'tools', items: run });
    } else {
      for (const m of run) rows.push({ kind: 'msg', m });
    }
    run = [];
  };
  for (const m of messages.value) {
    // 运行中（pending）的卡不进组：调用状态必须始终可见
    if (m.tool && !m.tool.pending) {
      run.push(m);
      continue;
    }
    flush();
    rows.push({ kind: 'msg', m });
  }
  flush();
  return rows;
});
function toggleToolGroup(key: number): void {
  if (toolGroupsOpen.has(key)) toolGroupsOpen.delete(key);
  else toolGroupsOpen.add(key);
}
function toolGroupSummary(items: RenderMsg[]): string {
  const labels = items.slice(0, 3).map((m) => toolLabel(m.tool!.name));
  return `${items.length} 个操作：${labels.join('、')}${items.length > 3 ? ' …' : ''}`;
}
/** 当前宠正在流式回复中（发送/停止按钮切换；切宠后仍以事件 sessionId 为准续接） */
const streaming = ref(false);
const draft = ref('');
const historyOpen = ref(false);
const inputEl = ref<HTMLTextAreaElement | null>(null);
const scrollEl = ref<HTMLDivElement | null>(null);
const unlisteners: UnlistenFn[] = [];

// ---------- LLM 配置态（未配置时显示引导） ----------
const chatSetup = ref<ChatSetup | null>(null);
const chatIssue = computed(() => chatSetupIssue(chatSetup.value, currentPet.value?.chatEnabled ?? false));

// ---------- Agent 任务模式（阶段 4：出站派发） ----------
interface TaskRun {
  /** 本地派发占位为空，运行记录由后端分配 ID。 */
  taskId: string;
  agentId: string;
  agentName: string;
  prompt: string;
  cwd: string;
  status: 'starting' | 'running' | 'ok' | 'failed' | 'cancelled';
  /** 运行中 = 流式 chunk 累积；done 后整体替换为最终输出 */
  output: string;
  /** 派发失败（命令未配置/目录不存在等） */
  dispatchError?: string;
  startedAt: number;
  /** 结束后由 done 事件/历史记录回填；展示用，运行中则按 nowTick 实时算 */
  durationMs?: number;
  exitCode?: number | null;
  /** 输出区展开（默认钳 180px 滚动，点击展开全量） */
  expand?: boolean;
}

/** Rust task_list 返回的落库行 */
interface PersistedTaskRow {
  id: number;
  petId: string;
  taskId: string;
  agentId: string;
  agentName: string;
  cwd: string;
  prompt: string;
  output: string;
  status: 'running' | 'ok' | 'failed' | 'cancelled';
  exitCode: number | null;
  durationMs: number;
  createdAt: number;
}
const mode = ref<'chat' | 'task'>('chat');
const taskDraft = ref('');
const composerDraft = computed({
  get: () => mode.value === 'task' ? taskDraft.value : draft.value,
  set: (value: string) => {
    if (mode.value === 'task') taskDraft.value = value;
    else draft.value = value;
  },
});
const agents = ref<AgentProfile[]>([]);
const agentId = ref(localStorage.getItem('pet-task-agent') || '');
const taskCwd = ref(localStorage.getItem('pet-task-cwd') || '');
const recentCwds = ref<string[]>(readRecentCwds());
const taskFormError = ref('');
const taskPickingDirectory = ref(false);
const focusedTask = ref<{ petId: string; taskId: string } | null>(null);
const taskFocusError = ref('');
const selectedAgent = computed(() => agents.value.find((agent) => agent.id === agentId.value));
/** 按桌宠缓存持久化记录和实时输出。 */
const tasksByPet = reactive(new Map<string, TaskRun[]>());
const taskRuns = computed(() => tasksByPet.get(currentPetId.value) ?? []);
const taskBusy = computed(() =>
  taskRuns.value.some((t) => t.status === 'starting' || t.status === 'running'),
);
const canDispatch = computed(
  () => !!currentPetId.value && !!selectedAgent.value && !!taskCwd.value.trim()
    && !!taskDraft.value.trim() && !taskBusy.value,
);
const nowTick = ref(Date.now());

function agentNameOf(id: string): string {
  return agents.value.find((a) => a.id === id)?.name || id || 'agent';
}

function readRecentCwds(): string[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem('pet-task-recent-cwds') ?? '[]');
    return Array.isArray(rows) ? rows.filter((entry): entry is string => typeof entry === 'string').slice(0, 5) : [];
  } catch {
    return [];
  }
}

async function chooseTaskDirectory(): Promise<void> {
  taskFormError.value = '';
  taskPickingDirectory.value = true;
  try {
    const directory = await invoke<string | null>('choose_task_directory');
    if (directory) taskCwd.value = directory;
  } catch (e) {
    taskFormError.value = String(e);
  } finally {
    taskPickingDirectory.value = false;
  }
}

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/** 任务卡片状态文案：运行中实时计时，结束后用落库的耗时 */
function taskStatusText(t: TaskRun): string {
  if (t.status === 'starting') return '派发中…';
  if (t.status === 'running') return `运行中 ${fmtDuration(nowTick.value - t.startedAt)}`;
  const dur = fmtDuration(t.durationMs ?? nowTick.value - t.startedAt);
  if (t.status === 'ok') return `完成 · ${dur}`;
  if (t.status === 'cancelled') return `已取消 · ${dur}`;
  return `失败 · ${dur}`;
}

const taskHistoryLoads = new Map<string, Promise<void>>();
let taskEventsReady = false;

async function loadTaskHistory(petId: string): Promise<void> {
  if (!petId || !taskEventsReady) return;
  const existing = taskHistoryLoads.get(petId);
  if (existing) return existing;
  const request = invoke<PersistedTaskRow[]>('task_list', { petId }).then((rows) => {
    const persisted: TaskRun[] = rows.map((r) => ({
        taskId: r.taskId,
        agentId: r.agentId,
        agentName: r.agentName || r.agentId || 'agent',
        prompt: r.prompt,
        cwd: r.cwd,
        status: r.status,
        output: r.output,
        startedAt: r.createdAt,
        durationMs: r.durationMs,
        exitCode: r.exitCode,
    }));
    const merged = mergeTaskHistory(persisted, tasksByPet.get(petId) ?? []);
    tasksByPet.set(petId, merged.slice(-20));
  }).catch(() => {
    // 读取失败时保留实时记录，重新进入任务页可再次读取。
  }).finally(() => taskHistoryLoads.delete(petId));
  taskHistoryLoads.set(petId, request);
  return request;
}

function pushTask(petId: string, run: TaskRun): void {
  const list = tasksByPet.get(petId) ?? [];
  list.push(run);
  // 上限 20 条，防长会话内存膨胀
  if (list.length > 20) list.splice(0, list.length - 20);
  tasksByPet.set(petId, list);
}

function updateTask(petId: string, taskId: string, fn: (t: TaskRun) => void): boolean {
  const list = tasksByPet.get(petId);
  const task = list?.find((row) => row.taskId === taskId);
  if (!list || !task) return false;
  fn(task);
  tasksByPet.set(petId, [...list]);
  return true;
}

async function dispatchTask(): Promise<void> {
  const prompt = taskDraft.value.trim();
  if (!prompt || !canDispatch.value) return;
  taskDraft.value = '';
  taskFormError.value = '';
  focusedTask.value = null;
  taskFocusError.value = '';
  autoGrow();
  followScroll = true;
  const petId = currentPetId.value;
  const cwd = taskCwd.value.trim();
  const targetAgent = agentId.value;
  pushTask(petId, {
    taskId: '',
    agentId: targetAgent,
    agentName: agentNameOf(targetAgent),
    prompt,
    cwd,
    status: 'starting',
    output: '',
    startedAt: Date.now(),
  });
  scrollBottom();
  try {
    await invoke('task_send', { args: { petId, agentId: targetAgent, cwd, prompt } });
    recentCwds.value = [cwd, ...recentCwds.value.filter((item) => item !== cwd)].slice(0, 5);
    localStorage.setItem('pet-task-recent-cwds', JSON.stringify(recentCwds.value));
    // 成功派发：运行卡片由 agent-task-start 事件回填 taskId
  } catch (e) {
    if (currentPetId.value === petId && !taskDraft.value) taskDraft.value = prompt;
    const list = tasksByPet.get(petId) ?? [];
    const t = [...list].reverse().find((x) => x.taskId === '' && x.status === 'starting');
    if (t) {
      t.status = 'failed';
      t.dispatchError = String(e);
      tasksByPet.set(petId, [...list]);
    }
  }
}

async function retryTask(task: TaskRun): Promise<void> {
  if (taskDraft.value.trim() && taskDraft.value.trim() !== task.prompt.trim()) {
    taskFormError.value = '请先处理输入框中的草稿，再重填这条任务。';
    inputEl.value?.focus();
    return;
  }
  taskDraft.value = task.prompt;
  taskCwd.value = task.cwd;
  const agentAvailable = agents.value.some((agent) => agent.id === task.agentId);
  agentId.value = agentAvailable ? task.agentId : '';
  taskFormError.value = agentAvailable ? '' : '原执行器已移除，请选择新的执行器。';
  await nextTick();
  autoGrow();
  inputEl.value?.focus();
}

async function stopTask(): Promise<void> {
  if (!currentPetId.value) return;
  try {
    await invoke('task_stop', { petId: currentPetId.value });
  } catch {
    // 停不掉就算了：done 事件仍会到来
  }
}

watch([agentId, taskCwd], () => {
  localStorage.setItem('pet-task-agent', agentId.value);
  localStorage.setItem('pet-task-cwd', taskCwd.value);
});

const currentPet = computed(() => pets.value.find((p) => p.id === currentPetId.value) ?? null);

const petLabel = (p: PetInfo): string => p.displayName || p.petpack || p.id;

const canSend = computed(
  () => !chatIssue.value && !streaming.value && draft.value.trim().length > 0,
);

// ---------- persona（人设解析共享模块：预设优先，其次皮肤包人设） ----------
const personaForPet = (pet: PetInfo | null) => resolvePersona(pet, aiPresets.value);

// ---------- 滚动跟随（用户上滚时暂停贴底） ----------
let followScroll = true;
function onScroll(): void {
  const el = scrollEl.value;
  if (!el) return;
  followScroll = el.scrollTop + el.clientHeight >= el.scrollHeight - 48;
}
function scrollBottom(): void {
  if (!followScroll) return;
  void nextTick(() => {
    if (!followScroll) return;
    const el = scrollEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

// ---------- 消息渲染 ----------
/** markdown 渲染缓存：消息数组任何响应式更新都会重跑模板，
 *  不缓存的话每条历史回复每次都重新 marked + DOMPurify */
const mdCache = new Map<string, string>();
/** 回复正文只当 markdown 渲染：模型输出（以及经 web_fetch 带回的网页内容）
 *  里的样式表、表单控件、id/name 一律不进 DOM，免得改写或遮蔽聊天界面 */
const MD_SANITIZE = {
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'iframe', 'object', 'embed'],
  FORBID_ATTR: ['style', 'id', 'name'],
};
function renderMd(text: string): string {
  const hit = mdCache.get(text);
  if (hit !== undefined) return hit;
  const html = DOMPurify.sanitize(marked.parse(text) as string, MD_SANITIZE);
  if (mdCache.size >= 300) mdCache.clear();
  mdCache.set(text, html);
  return html;
}

/** 聊天里的链接不在 webview 内导航：只把 http/https/mailto 交给系统浏览器。
 *  auxclick（中键）同样拦截，否则 WebView 会自行开新窗导航 */
function onMdClick(e: MouseEvent): void {
  const target = e.target as HTMLElement | null;
  const a = target?.closest('a');
  if (!(a instanceof HTMLAnchorElement)) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^(https?:|mailto:)/i.test(href)) void openUrl(href);
}

/** 工具类别 → 图标（任务协作=机器人，网页=地球，提醒待办=闹钟，剪贴板，其余=扳手） */
function toolIcon(name: string) {
  if (name === 'dispatch_task' || name === 'check_tasks') return IcBot;
  if (name === 'web_fetch' || name === 'open_url') return IcGlobe;
  if (name === 'add_todo' || name === 'create_alarm' || name === 'list_reminders') return IcClock;
  if (name === 'read_clipboard' || name === 'write_clipboard') return IcClipboard;
  return IcTool;
}

/** 收口一条「调用中」的工具卡：按 idx 从后往前对位（同轮同名多工具不串卡） */
function finalizeToolCard(idx: number, name: string, args: string, result: string, ok: boolean): void {
  const m = [...messages.value]
    .reverse()
    .find((x) => x.tool?.pending && x.tool.idx === idx && x.tool.name === name);
  if (m?.tool) {
    m.tool.result = result;
    m.tool.ok = ok;
    m.tool.pending = false;
    m.tool.args = args;
    messages.value = [...messages.value]; // 触发响应式
  } else {
    messages.value.push({
      id: nextLocalId(),
      role: 'system',
      content: '',
      tool: { name, args, result, ok },
    });
  }
}

/** 流被取消/出错时，把还挂着「调用中」的工具卡收口成中断态 */
function failPendingToolCards(reason: string): void {
  for (const m of messages.value) {
    if (m.tool?.pending) {
      m.tool.pending = false;
      m.tool.ok = false;
      m.tool.result = reason;
    }
  }
}

/** 工具轮开始前收掉流式占位：有文本的转为普通消息保留，
 *  空占位直接移除——否则多轮工具间留下一串空气泡 */
function dropEmptyStreaming(): void {
  const m = messages.value.find((x) => x.streaming);
  if (!m) return;
  if (m.content) {
    m.streaming = false;
    messages.value = [...messages.value];
  } else {
    messages.value = messages.value.filter((x) => x !== m);
  }
}

async function loadMessages(sessionId: number): Promise<void> {
  try {
    const rows = await invoke<ChatMsgTs[]>('chat_load_session', { sessionId });
    // system 行里的工具日志展开成工具卡片（与实时 chat-tool 事件同构）
    const out: RenderMsg[] = [];
    for (const r of rows) {
      const log = r.role === 'system' ? parseToolLog(r.content) : null;
      if (log) {
        for (const c of log.calls) {
          out.push({ id: -r.id * 100 - out.length, role: 'system', content: '', tool: c });
        }
      } else {
        out.push({ id: r.id, role: r.role, content: r.content });
      }
    }
    messages.value = out;
    toolGroupsOpen.clear(); // 换会话：聚合组展开状态一并重置（旧 key 无意义）
    followScroll = true;
    scrollBottom();
  } catch {
    messages.value = [];
  }
}

async function refreshSessions(): Promise<void> {
  if (!currentPetId.value) return;
  try {
    sessions.value = await invoke<ChatSessionTs[]>('chat_list_sessions', { petId: currentPetId.value });
  } catch {
    sessions.value = [];
  }
}

function newConversation(): void {
  // 新建对话视为放弃当前生成：真正取消后台流（设置页对话记录同款），
  // 否则停止键消失后下一条消息只会得到「还在回复上一条消息」，直到旧流自己结束
  if (currentRunId.value !== null) void stop();
  awaitingStart = false;
  pendingOwnSend = false;
  currentSessionId.value = null;
  currentRunId.value = null;
  messages.value = [];
  streaming.value = false;
  historyOpen.value = false;
  followScroll = true;
  inputEl.value?.focus();
}

async function openSession(id: number): Promise<void> {
  if (id !== currentSessionId.value) {
    // 切到别的会话：在途发送的 start 不能再把视图拽回去
    awaitingStart = false;
    pendingOwnSend = false;
    // 切回仍在生成的会话：恢复代次让 delta/done 通过过滤续接；
    // 没有活跃 run 才解除流式态（旧流的 done 靠 runId 过滤丢弃）
    const run = runBySession.get(id) ?? null;
    currentRunId.value = run;
    streaming.value = run !== null;
  }
  currentSessionId.value = id;
  historyOpen.value = false;
  await loadMessages(id);
  // 加载期间 run 可能刚好完成（done 已删登记）：别恢复一个已结束的流式态
  if (streaming.value && !runBySession.has(id)) streaming.value = false;
  // 历史加载会清掉流式占位：仍在生成则重建一个接后续 delta（done 带全文收口）
  if (streaming.value && !messages.value.some((m) => m.streaming)) {
    messages.value.push({ id: nextLocalId(), role: 'assistant', content: '', streaming: true });
    scrollBottom();
  }
}

async function deleteSession(id: number): Promise<void> {
  const title = sessions.value.find((s) => s.id === id)?.title || '（无标题）';
  const ok = await confirm(`确定删除会话「${title}」？此操作不可恢复。`, {
    title: '删除会话',
    kind: 'warning',
  });
  if (!ok) return;
  try {
    await invoke('chat_delete_session', { sessionId: id });
    sessions.value = sessions.value.filter((s) => s.id !== id);
    runBySession.delete(id);
    if (currentSessionId.value === id) newConversation();
  } catch {
    // 忽略：列表稍后刷新自然收敛
  }
}

async function switchPet(petId: string): Promise<void> {
  if (petId === currentPetId.value) return;
  if (focusedTask.value?.petId !== petId) {
    focusedTask.value = null;
    taskFocusError.value = '';
  }
  currentPetId.value = petId;
  awaitingStart = false;
  pendingOwnSend = false;
  currentSessionId.value = null;
  currentRunId.value = null;
  runBySession.clear();
  messages.value = [];
  streaming.value = false;
  void loadTaskHistory(petId);
  await refreshSessions();
  const latest = sessions.value[0];
  if (latest) await openSession(latest.id);
}

// ---------- 发送 / 停止 ----------
async function send(): Promise<void> {
  if (!canSend.value || !currentPetId.value) return;
  const text = draft.value.trim();
  if (!text) return;
  // await 前快照：解析人设期间用户可能切宠/切会话，发送目标不能跟着漂移
  const petId = currentPetId.value;
  const sessionId = currentSessionId.value;
  const pet = currentPet.value;
  draft.value = '';
  autoGrow();
  followScroll = true;
  messages.value.push({ id: nextLocalId(), role: 'user', content: text });
  messages.value.push({ id: nextLocalId(), role: 'assistant', content: '', streaming: true });
  streaming.value = true;
  // 先清空旧代次：停止后立刻重发时，旧流迟到的 done 不能收口新消息
  currentRunId.value = null;
  scrollBottom();
  const persona = await personaForPet(pet);
  const nowLocal = new Date().toLocaleString('zh-CN', { hour12: false });
  awaitingStart = true;
  pendingOwnSend = true;
  const seq = ++sendSeq;
  try {
    await invoke('chat_send', {
      args: {
        petId,
        sessionId,
        text,
        persona: persona ?? null,
        nowLocal,
      },
    });
    // 命令在整轮流结束后才返回；正常情况下 done/error 事件先于它到达并已复位。
    // 返回时仍在流式态 = 终态事件没送达（被过滤或丢失）：必须兜底复位，
    // 否则空泡常驻、发送禁用、停止无效。只认最新一次发送——停止后立刻重发时，
    // 上一条的返回不能把新流的流式态复位
    if (seq === sendSeq && petId === currentPetId.value && streaming.value) {
      // 先看流式占位里有没有已流出的文字，再收口：有内容就不该报「没有收到回复」
      const hadText = !!messages.value.find((m) => m.streaming)?.content.trim();
      dropEmptyStreaming();
      awaitingStart = false;
      pendingOwnSend = false;
      streaming.value = false;
      currentRunId.value = null;
      if (!hadText) {
        pushSysMsg('没有收到回复，请重试', true);
        scrollBottom();
      }
    }
  } catch (e) {
    awaitingStart = false;
    pendingOwnSend = false;
    streaming.value = false;
    messages.value = messages.value.filter((m) => !m.streaming);
    messages.value.push({ id: nextLocalId(), role: 'system', content: `发送失败：${e}`, error: true });
    scrollBottom();
  }
}

async function stop(): Promise<void> {
  if (!currentPetId.value) return;
  // 自己那条还没等到 start 就停止：别再让迟到的 start 把视图接管回来
  awaitingStart = false;
  pendingOwnSend = false;
  try {
    await invoke('chat_stop', { petId: currentPetId.value });
  } catch {
    // 停不掉就算了：chat-done 仍会到来
  }
}

// ---------- 语音输入（共享模块：录音 → ASR → 识别完成自动发送） ----------
function pushSysMsg(text: string, error = false): void {
  messages.value.push({ id: nextLocalId(), role: 'system', content: text, error });
  scrollBottom();
}

/** 语音识别引擎（设置里切换；local = SenseVoice 离线） */
const asrEngine = ref<'cloud' | 'local'>('cloud');
/** 本地识别模型是否已下载（决定本地引擎下麦克风是否显示） */
const localInstalled = ref(false);
/** 麦克风可用性：云端 = LLM 已配置；本地 = 模型已下载 */
const asrUsable = computed(() => !chatIssue.value && (asrEngine.value === 'local' ? localInstalled.value : chatSetup.value?.asrApiKeySet));
const voice = createVoiceInput(
  () => asrEngine.value,
  (text) => {
    draft.value = text;
    autoGrow();
    void send(); // 识别完成直接发送（说完即发）
  },
  (msg) => pushSysMsg(msg, true),
);

/** 错误码 → 用户话术 */
function chatErrorMessage(code: string, message: string): string {
  if (code === 'not-configured') return '还没有配置 AI 服务：设置 → 全局设置 → AI 对话';
  if (code === 'no-api-key') return '还没有保存 API key';
  if (code === 'not-enabled') return '这只桌宠的对话已关闭：设置 → 桌宠 → 互动';
  if (code === 'busy') return '它还在回复上一条消息';
  return message;
}

function appendDelta(sessionId: number, delta: string): void {
  let m = messages.value.find((x) => x.streaming);
  if (!m) {
    // 占位被外部刷新清掉（如切会话又切回）：重建占位续接
    m = { id: nextLocalId(), role: 'assistant', content: '', streaming: true };
    messages.value.push(m);
  }
  m.content += delta;
  void sessionId;
  scrollBottom();
}

// ---------- 输入框自适应高度（1–6 行） ----------
function autoGrow(): void {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
}

function onInputKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    // 任务模式下 Enter 是派发（与发送按钮/占位文案一致），不是聊天发送
    if (mode.value === 'task') void dispatchTask();
    else void send();
  }
}

async function openSettings(): Promise<void> {
  try {
    await invoke('run_pet_menu_action', { action: 'settings' });
  } catch {
    // 浏览器预览无后端
  }
}

async function openChatSetup(): Promise<void> {
  try {
    if (!chatSetupIssue(chatSetup.value, true) && currentPetId.value) {
      await invoke('open_pet_interaction', { petId: currentPetId.value });
    } else {
      await invoke('open_settings_section', { section: 'ai' });
    }
  } catch (e) {
    pushSysMsg(`打开设置失败：${e}`, true);
  }
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function refreshLlmState(): Promise<void> {
  try {
    chatSetup.value = await invoke<ChatSetup>('get_llm_prefs');
    // 本地识别模型状态（麦克风可用性跟着引擎走）
    void invoke<{ installed: boolean }>('asr_local_status')
      .then((st) => {
        localInstalled.value = st.installed;
      })
      .catch(() => {});
  } catch {
    chatSetup.value = { enabled: false, baseUrl: '', model: '', apiKeySet: false };
  }
}

interface ChatTarget { petId: string | null; task: boolean; taskId: string | null }

async function showTaskHistory(): Promise<void> {
  const petId = currentPetId.value;
  if (!taskEventsReady || mode.value !== 'task') return;
  const target = focusedTask.value;
  await loadTaskHistory(petId);
  await nextTick();
  if (currentPetId.value !== petId || mode.value !== 'task' || target !== focusedTask.value) return;
  if (target?.petId !== petId) {
    scrollBottom();
    return;
  }
  const card = scrollEl.value?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(target.taskId)}"]`);
  if (!card) {
    taskFocusError.value = '暂时无法加载这条任务结果。';
    return;
  }
  card.scrollIntoView({ block: 'nearest' });
  card.focus({ preventScroll: true });
}

async function consumeChatFocus(): Promise<void> {
  const focus = await invoke<ChatTarget | null>('take_chat_focus').catch(() => null);
  if (!focus) return;
  taskFocusError.value = '';
  focusedTask.value = focus.petId && focus.taskId ? { petId: focus.petId, taskId: focus.taskId } : null;
  followScroll = !focusedTask.value;
  mode.value = focus.task ? 'task' : 'chat';
  if (focus.petId && focus.petId !== currentPetId.value) await switchPet(focus.petId);
  if (focus.task) await showTaskHistory();
}

onMounted(async () => {
  // 桌宠列表 + 初次定位（右键菜单"和它聊天"带来的 focus）
  try {
    const s = await loadSettings();
    pets.value = s.pets;
    agents.value = s.agents;
    aiPresets.value = s.aiPresets;
    asrEngine.value = s.asrEngine;
    if (!agentId.value) agentId.value = s.agents[0]?.id ?? '';
  } catch {
    pets.value = [];
  }
  const focus = await invoke<ChatTarget | null>('take_chat_focus').catch(() => null);
  currentPetId.value = focus?.petId ?? pets.value[0]?.id ?? '';
  if (focus?.task) mode.value = 'task';
  if (focus?.petId && focus.taskId) {
    focusedTask.value = { petId: focus.petId, taskId: focus.taskId };
    followScroll = false;
  }
  await refreshLlmState();
  await refreshSessions();
  const latest = sessions.value[0];
  if (latest) await openSession(latest.id);
  inputEl.value?.focus();

  // 聊天事件流统一由 pet/chatStream.ts 过滤/分派（设置页的对话记录页共用同一份）
  unlisteners.push(
    ...(await subscribeChatStream(
      {
        petId: () => currentPetId.value,
        sessionId: () => currentSessionId.value,
        runId: () => currentRunId.value,
        awaitingStart: () => awaitingStart,
      },
      {
        // 本轮新建/复用了会话：接住 Rust 建的 sessionId 与本次生成代次
        start: (p) => {
          // 自己发出的那条：用户气泡在 send() 里已经补过，不能再补一遍
          // （期间可能被别的窗口的 busy 回执复位过流式态，这里只需把占位重建起来）
          const own = pendingOwnSend;
          pendingOwnSend = false;
          awaitingStart = false;
          currentRunId.value = p.runId;
          currentSessionId.value = p.sessionId;
          if (p.runId !== null) runBySession.set(p.sessionId, p.runId);
          if (!streaming.value) {
            if (!own) messages.value.push({ id: nextLocalId(), role: 'user', content: p.userText });
            messages.value.push({ id: nextLocalId(), role: 'assistant', content: '', streaming: true });
            streaming.value = true;
            followScroll = true;
            scrollBottom();
          }
          void refreshSessions();
        },
        delta: (sessionId, delta) => appendDelta(sessionId, delta),
        // Agent 工具轮：先插「调用中」卡 → chat-tool 按 idx 收口（后续 delta 由 appendDelta 重建气泡续流）
        toolStart: (p) => {
          dropEmptyStreaming();
          messages.value.push({
            id: nextLocalId(),
            role: 'system',
            content: '',
            tool: { name: p.name, args: p.args, result: '', pending: true, idx: p.idx },
          });
          scrollBottom();
        },
        tool: (p) => {
          dropEmptyStreaming();
          finalizeToolCard(p.idx, p.name, p.args, p.result, p.ok);
          scrollBottom();
        },
        done: (p) => {
          streaming.value = false;
          awaitingStart = false;
          pendingOwnSend = false;
          if (p.cancelled) failPendingToolCards('（已取消）');
          if (p.sessionId !== currentSessionId.value) return;
          const m = messages.value.find((x) => x.streaming);
          if (m) {
            m.content = p.content;
            m.streaming = false;
            if (p.cancelled) m.content += '\n（已停止）';
          }
          scrollBottom();
        },
        error: (p) => {
          awaitingStart = false;
          pendingOwnSend = false;
          streaming.value = false;
          failPendingToolCards('（中断）');
          // 出错前已流出的文字保留（Rust 已落库，重开会话也还在）：只摘掉还没内容的空占位
          dropEmptyStreaming();
          messages.value.push({
            id: nextLocalId(),
            role: 'system',
            content: chatErrorMessage(p.code, p.message),
            error: true,
          });
          scrollBottom();
        },
      },
    )),
  );
  // 活跃 run 登记清理不受视图 scope 限制：切走的会话在后台完成时，
  // 上面的 done/error 会被 runId 过滤掉，这里按桌宠兜底删登记，
  // 否则切回时误恢复一个早已结束的流式态
  unlisteners.push(
    await listen<{ petId: string; sessionId: number | null; runId: number | null }>('chat-done', (e) => {
      const { petId, sessionId, runId } = e.payload;
      if (petId !== currentPetId.value || sessionId === null) return;
      // 只清本代次的登记：停止后同会话立刻重发时，旧流迟到的 done 不能删掉新流的登记
      if (runId === null || runBySession.get(sessionId) === runId) runBySession.delete(sessionId);
    }),
  );
  unlisteners.push(
    await listen<{ petId: string; sessionId: number | null; runId: number | null }>('chat-error', (e) => {
      const { petId, sessionId, runId } = e.payload;
      if (petId !== currentPetId.value || sessionId === null) return;
      if (runId === null || runBySession.get(sessionId) === runId) runBySession.delete(sessionId);
    }),
  );
  unlisteners.push(
    await listen('chat-focus-changed', () => {
      void consumeChatFocus();
    }),
  );
  await consumeChatFocus();
  unlisteners.push(
    await listen('llm-prefs-changed', () => {
      void refreshLlmState();
    }),
  );
  // 识别引擎切换 / 本地模型下载删除：麦克风可用性跟着变
  unlisteners.push(
    await listen<{ asrEngine?: string }>('global-prefs-changed', (e) => {
      if (e.payload.asrEngine) asrEngine.value = e.payload.asrEngine === 'local' ? 'local' : 'cloud';
    }),
  );
  unlisteners.push(
    await listen<{ installed: boolean }>('asr-local-changed', (e) => {
      localInstalled.value = e.payload.installed;
    }),
  );
  unlisteners.push(
    await listen('pets-changed', async () => {
      try {
        const s = await loadSettings();
        pets.value = s.pets;
        asrEngine.value = s.asrEngine;
        if (!pets.value.some((p) => p.id === currentPetId.value)) {
          // 当前桌宠被删：会话、消息、流式态一并重置并打开新桌宠的最新会话，
          // 否则下一只宠名下还显示旧消息，每次发送都报「会话不属于这只桌宠」
          await switchPet(pets.value[0]?.id ?? '');
        }
      } catch {
        /* 忽略 */
      }
    }),
  );
  // ---------- Agent 任务事件（阶段 4） ----------
  unlisteners.push(
    await listen<{ petId: string; taskId: string; agentId: string; agentName: string; prompt: string; cwd: string }>(
      'agent-task-start',
      (e) => {
        const { petId, taskId, agentId, agentName, prompt, cwd } = e.payload;
        const list = tasksByPet.get(petId) ?? [];
        // 接住派发时的乐观占位（taskId 还是 ''）
        const opt = [...list].reverse().find((x) =>
          x.taskId === '' && x.status === 'starting' && x.prompt === prompt && x.agentId === agentId,
        );
        if (list.some((task) => task.taskId === taskId)) {
          if (opt) {
            tasksByPet.set(petId, list.filter((task) => task !== opt));
          }
          return;
        }
        if (opt) {
          opt.taskId = taskId;
          opt.status = 'running';
          opt.agentName = agentName;
          opt.cwd = cwd;
          tasksByPet.set(petId, [...list]);
        } else {
          pushTask(petId, {
            taskId,
            agentId,
            agentName,
            prompt,
            cwd,
            status: 'running',
            output: '',
            startedAt: Date.now(),
          });
        }
      },
    ),
  );
  unlisteners.push(
    await listen<{ petId: string; taskId: string; chunk: string }>('agent-task-output', (e) => {
      updateTask(e.payload.petId, e.payload.taskId, (t) => {
        t.output += e.payload.chunk;
      });
      scrollBottom();
    }),
  );
  unlisteners.push(
    await listen<{ petId: string; taskId: string; ok: boolean; cancelled: boolean; output: string; durationMs: number; exitCode: number | null }>(
      'agent-task-done',
      (e) => {
        const update = (t: TaskRun) => {
          t.status = e.payload.cancelled ? 'cancelled' : e.payload.ok ? 'ok' : 'failed';
          t.output = e.payload.output;
          t.durationMs = e.payload.durationMs;
          t.exitCode = e.payload.exitCode;
        };
        if (!updateTask(e.payload.petId, e.payload.taskId, update)) {
          void loadTaskHistory(e.payload.petId).then(() => updateTask(e.payload.petId, e.payload.taskId, update));
        }
        scrollBottom();
      },
    ),
  );
  taskEventsReady = true;
  if (mode.value === 'task') void showTaskHistory();
  else void loadTaskHistory(currentPetId.value);
  unlisteners.push(
    await listen<AgentProfile[]>('agents-changed', (e) => {
      agents.value = e.payload;
      if (!agents.value.some((a) => a.id === agentId.value)) {
        agentId.value = agents.value[0]?.id ?? '';
      }
    }),
  );
  // 人设预设变更（设置页保存后）即时生效：persona 解析的输入
  unlisteners.push(
    await listen<AiPreset[]>('ai-presets-changed', (e) => {
      aiPresets.value = e.payload;
    }),
  );
  // 皮肤包内容变更（编辑器保存）：清人设缓存，下一句就用新人设
  unlisteners.push(
    await listen<{ id: string }>('petpack-changed', (e) => {
      invalidatePersonaCache(e.payload.id);
    }),
  );
  // 运行中任务耗时刷新（1s 节拍）
  const tick = window.setInterval(() => {
    nowTick.value = Date.now();
  }, 1000);
  onUnmounted(() => window.clearInterval(tick));
});

watch(currentPetId, () => inputEl.value?.focus());
watch(mode, (value) => {
  if (value === 'task') void loadTaskHistory(currentPetId.value);
  else taskFocusError.value = '';
});
</script>

<template>
  <div class="chat" @click="historyOpen = false">
    <div class="titlebar" data-tauri-drag-region>
      <span class="tb-title" data-tauri-drag-region><IcChat :size="14" /> 聊天</span>
      <select
        :value="currentPetId"
        class="pet-select"
        title="和哪只桌宠聊天"
        @change="switchPet(($event.target as HTMLSelectElement).value)"
        @click.stop
      >
        <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
      </select>
      <div class="mode-seg" @click.stop>
        <button :class="{ on: mode === 'chat' }" :aria-pressed="mode === 'chat'" @click="mode = 'chat'">聊天</button>
        <button :class="{ on: mode === 'task' }" :aria-pressed="mode === 'task'" @click="mode = 'task'">任务</button>
      </div>
      <div class="tb-actions" @click.stop>
        <button v-if="mode === 'chat'" class="tb-btn" title="历史会话" @click="historyOpen = !historyOpen"><IcHistory :size="14" /></button>
        <button v-if="mode === 'chat'" class="tb-btn" title="新对话" @click="newConversation"><IcPlus :size="14" /></button>
        <button class="tb-btn" title="设置" @click="openSettings"><IcGear :size="14" /></button>
        <button class="tb-btn" title="最小化" @click="chatWin?.minimize()">—</button>
        <button class="tb-btn close" title="关闭" @click="chatWin?.close()">×</button>
      </div>
    </div>

    <div class="chat-body">
      <div ref="scrollEl" class="messages" @scroll="onScroll">
        <!-- 未配置引导 -->
        <div v-if="pets.length === 0" class="empty">
          <b>还没有桌宠</b>
          <span>先在设置里添加一只桌宠吧</span>
          <button class="primary" @click="openSettings">去设置</button>
        </div>
        <!-- 任务模式：agent 派发记录 -->
        <template v-else-if="mode === 'task'">
          <p v-if="taskFocusError" class="tk-err" role="alert">{{ taskFocusError }}</p>
          <div v-if="taskRuns.length === 0" class="empty soft">
            <b>给 {{ currentPet ? petLabel(currentPet) : '它' }} 派个任务</b>
            <span>输入任务内容，选好 agent 和工作目录后派发；完成后它会播报结果</span>
          </div>
          <article
            v-for="(t, i) in taskRuns"
            :key="t.taskId || `pending-${i}`"
            class="task-card"
            :class="[t.status, { targeted: t.taskId && t.taskId === focusedTask?.taskId }]"
            :data-task-id="t.taskId || undefined"
            :aria-label="`${t.agentName}，${taskStatusText(t)}`"
            tabindex="-1"
          >
            <div class="tk-head">
              <span class="tk-agent"><IcBot :size="13" /> {{ t.agentName }}</span>
              <span class="tk-status" :data-s="t.status">{{ taskStatusText(t) }}</span>
              <button v-if="t.status === 'running'" class="tk-stop" @click="stopTask"><IcStop :size="12" /> 停止</button>
              <button v-else-if="t.status === 'failed' || t.status === 'cancelled'" class="tk-stop" :disabled="taskBusy" @click="retryTask(t)">重填任务</button>
            </div>
            <div class="tk-prompt">{{ t.prompt }}</div>
            <div v-if="t.cwd" class="tk-cwd" :title="t.cwd">{{ t.cwd }}</div>
            <div v-if="t.dispatchError" class="tk-err">派发失败：{{ t.dispatchError }}</div>
            <div v-if="t.status === 'failed' && t.exitCode != null" class="tk-summary">退出码 {{ t.exitCode }}</div>
            <div v-if="t.output" class="tk-output-header">
              <span>任务输出</span>
              <button class="tk-stop" :aria-expanded="!!t.expand" @click="t.expand = !t.expand">{{ t.expand ? '收起' : '展开' }}</button>
            </div>
            <pre v-if="t.output" class="tk-output" :class="{ expanded: t.expand }" tabindex="0">{{ t.output }}</pre>
          </article>
        </template>
        <div v-else-if="chatIssue && messages.length === 0" class="empty">
          <b>{{ chatIssue }}</b>
          <button v-if="chatSetup" class="primary" @click="openChatSetup">去设置</button>
        </div>
        <template v-else>
          <div v-if="messages.length === 0" class="empty soft">
            <b>和 {{ currentPet ? petLabel(currentPet) : '它' }} 聊点什么吧</b>
            <span>它会带着这只皮肤的人设回答（可在皮肤编辑器里设定）</span>
          </div>
          <template v-for="row in chatRows" :key="row.kind === 'msg' ? row.m.id : `tg-${row.items[0]!.id}`">
            <!-- 连续工具卡 ≥3 张的折叠摘要行（点击展开为逐卡；pending 卡永远不进组） -->
            <div
              v-if="row.kind === 'tools'"
              class="msg toolcard toolgroup"
              :class="{ failed: row.items.some((m) => m.tool!.ok === false) }"
              title="点击展开全部工具调用"
              @click="toggleToolGroup(row.items[0]!.id)"
            >
              <span class="tc-icon"><component :is="toolIcon(row.items[0]!.tool!.name)" :size="13" /></span>
              <b>{{ toolGroupSummary(row.items) }}</b>
              <span class="tg-hint">展开</span>
            </div>
            <div
              v-else
              class="msg"
              :class="{ user: row.m.role === 'user', bot: row.m.role === 'assistant', sys: row.m.role === 'system', err: row.m.error, toolcard: !!row.m.tool }"
            >
              <template v-if="row.m.tool">
                <div
                  class="tool-card"
                  :class="{ running: row.m.tool.pending, failed: row.m.tool.ok === false }"
                  @click="row.m.tool.expand = !row.m.tool.expand"
                >
                  <div class="tc-head">
                    <span class="tc-icon"><component :is="toolIcon(row.m.tool.name)" :size="13" /></span>
                    <b>{{ toolLabel(row.m.tool.name) }}</b>
                    <code v-if="toolArgsSummary(row.m.tool.name, row.m.tool.args)" class="tc-args">{{ toolArgsSummary(row.m.tool.name, row.m.tool.args) }}</code>
                    <span v-if="row.m.tool.pending" class="tc-pending"><i></i><i></i><i></i>调用中</span>
                    <span v-else class="tc-result">{{ row.m.tool.result || (row.m.tool.ok === false ? '失败' : '完成') }}</span>
                  </div>
                  <div v-if="row.m.tool.expand && (row.m.tool.args !== '{}' || row.m.tool.result.length > 80)" class="tc-detail">
                    <div v-if="row.m.tool.args !== '{}'" class="tc-detail-row"><i>参数</i>{{ row.m.tool.args }}</div>
                    <div v-if="row.m.tool.result" class="tc-detail-row"><i>结果</i>{{ row.m.tool.result }}</div>
                  </div>
                </div>
              </template>
              <template v-else-if="row.m.role === 'assistant' && !row.m.streaming">
                <div class="md" v-html="renderMd(row.m.content)" @click="onMdClick" @auxclick="onMdClick"></div>
              </template>
              <template v-else-if="row.m.streaming">
                <span class="plain">{{ row.m.content }}<span class="cursor">▌</span></span>
              </template>
              <template v-else>
                <span class="plain">{{ row.m.content }}</span>
              </template>
            </div>
          </template>
        </template>
      </div>

      <!-- 历史会话抽屉 -->
      <div v-if="historyOpen" class="history" @click.stop>
        <div class="history-head">
          <b>历史会话</b>
          <button class="tb-btn" @click="historyOpen = false">×</button>
        </div>
        <div class="history-list">
          <div v-if="sessions.length === 0" class="history-empty">还没有对话记录</div>
          <div
            v-for="s in sessions"
            :key="s.id"
            class="history-item"
            :class="{ on: s.id === currentSessionId }"
            @click="openSession(s.id)"
          >
            <div class="hi-main">
              <span class="hi-title">{{ s.title || '（无标题）' }}</span>
              <span class="hi-time">{{ formatTime(s.updatedAt) }}</span>
            </div>
            <button class="hi-del" title="删除这个会话" @click.stop="deleteSession(s.id)">×</button>
          </div>
        </div>
      </div>
    </div>

    <div class="composer">
      <button v-if="mode === 'chat' && chatIssue && messages.length > 0" class="primary composer-notice" @click="openChatSetup">{{ chatIssue }} · 去设置</button>
      <div v-if="mode === 'task' && pets.length > 0" class="agent-row">
        <select v-model="agentId" class="agent-select" title="用哪个 agent 执行">
          <option v-if="agents.length === 0" value="" disabled>先在设置里配置 agent</option>
          <option v-else value="" disabled>选择执行器</option>
          <option v-for="a in agents" :key="a.id" :value="a.id">{{ a.name }}</option>
        </select>
        <input v-model="taskCwd" class="agent-cwd" type="text" list="task-recent-cwds" aria-label="工作目录" placeholder="工作目录" spellcheck="false" />
        <datalist id="task-recent-cwds"><option v-for="cwd in recentCwds" :key="cwd" :value="cwd"></option></datalist>
        <button class="task-pick" :disabled="taskPickingDirectory" @click="chooseTaskDirectory">浏览…</button>
      </div>
      <span v-if="mode === 'task' && taskFormError" class="composer-notice tk-err" role="alert">{{ taskFormError }}</span>
      <textarea
        ref="inputEl"
        v-model="composerDraft"
        rows="1"
        :placeholder="mode === 'task' ? '要派发的任务内容…（Enter 派发，Shift+Enter 换行）' : '说点什么…（Enter 发送，Shift+Enter 换行）'"
        :disabled="pets.length === 0 || (mode === 'chat' && !!chatIssue)"
        @keydown="onInputKeydown"
        @input="autoGrow"
      ></textarea>
      <button
        v-if="mode === 'chat' && asrUsable"
        class="mic-btn"
        :class="{ on: voice.recording.value }"
        :disabled="voice.busy.value || streaming"
        :title="voice.recording.value ? '再点一下结束并发送' : '按一下开始说话（再点一下发送）'"
        @click="voice.toggle()"
      >
        <span v-if="voice.busy.value" class="mic-hint">识别中…</span>
        <span v-else-if="voice.recording.value" class="mic-dot"></span>
        <IcMic v-else :size="17" />
      </button>
      <button v-if="mode === 'chat' && streaming" class="stop-btn" title="停止生成" @click="stop"><IcStop :size="12" /> 停止</button>
      <button v-else-if="mode === 'task' && taskBusy" class="stop-btn" :disabled="!taskRuns.some((run) => run.status === 'running')" title="停止任务" @click="stopTask"><IcStop :size="12" /> 停止</button>
      <button v-else-if="mode === 'task'" class="send-btn" :disabled="!canDispatch" title="派发任务" @click="dispatchTask">派发</button>
      <button v-else class="send-btn" :disabled="!canSend" title="发送" @click="send">发送</button>
    </div>
  </div>
</template>

<style>
.composer-notice { flex-basis: 100%; }
.task-pick { padding: 4px 6px; flex: none; font: inherit; color: var(--accent-deep); border: 1px solid var(--border); border-radius: 6px; background: var(--panel); }
.tk-cwd { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--text-3); }
/* 主题 token 统一由 src/ui/theme.css 在 :root 提供（main.ts 注入，全窗口共享）。
   color-scheme 只在不透明窗口声明：让原生 select/滚动条随主题，且不波及透明窗口 */
html {
  color-scheme: light;
}
html[data-theme='dark'] {
  color-scheme: dark;
}
.chat *::-webkit-scrollbar {
  width: 0;
  height: 0;
}

.chat {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 14px;
}

.chat *,
.chat *::before,
.chat *::after {
  box-sizing: border-box;
}

/* ---------- 自绘标题栏 ---------- */
.titlebar {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 8px 0 14px;
  background: var(--panel);
  border-bottom: 1px solid var(--border-soft);
  flex: none;
  user-select: none;
}

.tb-title {
  font-weight: 700;
  font-size: 13px;
}

.pet-select {
  font: inherit;
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 8px;
  border: 1px solid var(--border-soft);
  background: var(--panel-2);
  color: var(--text);
  cursor: pointer;
  max-width: 140px;
}

.tb-actions {
  margin-left: auto;
  display: flex;
  gap: 2px;
}

.tb-btn {
  width: 28px;
  height: 26px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  cursor: pointer;
}

.tb-btn:hover {
  background: var(--panel-deep);
  color: var(--text);
}

.tb-btn.close:hover {
  background: var(--danger);
  color: var(--accent-ink);
}

/* ---------- 聊天/任务模式切换 ---------- */
.mode-seg {
  display: flex;
  background: var(--panel-2);
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  padding: 2px;
  gap: 2px;
}

.mode-seg button {
  border: none;
  background: transparent;
  color: var(--text-3);
  font: inherit;
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 6px;
  cursor: pointer;
}

.mode-seg button.on {
  background: var(--accent);
  color: var(--accent-ink);
}

/* ---------- 任务卡片 ---------- */
.task-card {
  width: 92%;
  align-self: center;
  background: var(--panel);
  border: 1px solid var(--border-soft);
  border-radius: 12px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.task-card.running,
.task-card.starting {
  border-color: var(--accent);
}

.task-card.failed {
  border-color: var(--danger-ink);
}

.task-card.targeted {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.tk-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.tk-agent {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 700;
  color: var(--text);
  background: var(--panel-deep);
  border-radius: 6px;
  padding: 2px 8px;
}

.tk-status {
  color: var(--text-3);
}

.tk-status[data-s='ok'] {
  color: var(--ok-ink);
}

.tk-status[data-s='failed'] {
  color: var(--danger-ink);
}

.tk-status[data-s='running'],
.tk-status[data-s='starting'] {
  color: var(--accent);
}

.tk-stop {
  margin-left: auto;
  border: none;
  border-radius: 8px;
  background: var(--panel-deep);
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
  padding: 3px 10px;
  cursor: pointer;
}

.tk-stop:hover {
  background: var(--danger-tint);
  color: var(--danger-ink);
}

.tk-prompt {
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
  background: var(--panel-2);
  border-radius: 8px;
  padding: 7px 10px;
}

.tk-err {
  font-size: 12px;
  color: var(--danger-ink);
}

.tk-summary, .tk-output-header {
  color: var(--text-2);
  font-size: 12px;
}

.tk-output-header {
  display: flex;
  align-items: center;
}

.tk-output {
  margin: 0;
  max-height: 180px;
  overflow-y: auto;
  scrollbar-width: none;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-2);
  background: var(--panel-deep);
  border-radius: 8px;
  padding: 8px 10px;
}

.tk-output.expanded {
  max-height: none;
}

/* ---------- 任务派发行 ---------- */
.agent-row {
  display: flex;
  gap: 6px;
  width: 100%;
}

.agent-select,
.agent-cwd {
  font: inherit;
  font-size: 12px;
  padding: 5px 8px;
  border-radius: 8px;
  border: 1px solid var(--border-soft);
  background: var(--panel-2);
  color: var(--text);
  outline: none;
}

.agent-select {
  max-width: 150px;
  cursor: pointer;
}

.agent-cwd {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
}

.agent-cwd:focus,
.agent-select:focus {
  border-color: var(--accent);
}

/* ---------- 消息流 ---------- */
.chat-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}

.messages {
  flex: 1;
  overflow-y: auto;
  scrollbar-width: none;
  padding: 14px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty {
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 28px;
  max-width: 280px;
  text-align: center;
  background: var(--panel);
  border: 1px solid var(--border-soft);
  border-radius: 14px;
  box-shadow: 0 6px 18px var(--accent-shadow);
}

.empty.soft {
  box-shadow: none;
  border-style: dashed;
}

.empty b {
  font-size: 14px;
}

.empty span {
  color: var(--text-3);
  font-size: 12px;
  line-height: 1.5;
}

.msg {
  max-width: 86%;
  padding: 9px 12px;
  border-radius: 12px;
  line-height: 1.6;
  word-break: break-word;
}

.msg.user {
  align-self: flex-end;
  background: var(--accent);
  color: var(--accent-ink);
  border-bottom-right-radius: 4px;
}

.msg.bot {
  align-self: flex-start;
  background: var(--panel);
  border: 1px solid var(--border-soft);
  border-bottom-left-radius: 4px;
}

.msg.sys {
  align-self: center;
  background: var(--panel-2);
  color: var(--text-3);
  font-size: 12px;
  padding: 5px 12px;
}

.msg.err {
  background: var(--danger-tint);
  color: var(--danger-ink);
}

/* ---------- 工具卡片（agent 工具轮） ---------- */
.msg.toolcard {
  align-self: center;
  background: var(--panel-2);
  border: 1px dashed var(--border);
  border-radius: 10px;
  padding: 5px 12px;
  max-width: 94%;
}

/* 连续工具卡的折叠摘要行 */
.msg.toolgroup {
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-2);
  user-select: none;
}
.msg.toolgroup b {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.msg.toolgroup.failed {
  border-color: var(--danger-ink);
  color: var(--danger-ink);
}
.msg.toolgroup .tg-hint {
  margin-left: auto;
  flex: none;
  font-size: 11px;
  color: var(--text-3);
}

.tool-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}

.tc-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.tc-icon {
  font-size: 13px;
  display: grid;
  place-items: center;
  color: var(--text-3);
}

.tool-card.running .tc-icon {
  color: var(--accent);
}

.tc-head b {
  color: var(--text);
  font-size: 12.5px;
  white-space: nowrap;
}

.tc-args {
  font-family: var(--font-mono);
  font-size: 11.5px;
  background: var(--panel-deep);
  border-radius: 4px;
  padding: 1px 6px;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tc-result {
  color: var(--ok-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 340px;
}

.tool-card.failed .tc-result {
  color: var(--danger-ink);
}

/* 调用中：三点脉冲 */
.tc-pending {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--accent);
  font-size: 11.5px;
}

.tc-pending i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--accent);
  animation: tcdot 1.1s ease-in-out infinite;
}

.tc-pending i:nth-child(2) {
  animation-delay: 0.18s;
}

.tc-pending i:nth-child(3) {
  animation-delay: 0.36s;
}

@keyframes tcdot {
  0%, 70%, 100% { transform: translateY(0); opacity: 0.45; }
  35% { transform: translateY(-3px); opacity: 1; }
}

/* 点击展开的完整参数/结果 */
.tc-detail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: text;
  user-select: text;
}

.tc-detail-row {
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-2);
  background: var(--panel-deep);
  border-radius: 6px;
  padding: 5px 8px;
  max-height: 220px;
  overflow-y: auto;
  scrollbar-width: none;
}

.tc-detail-row i {
  font-style: normal;
  color: var(--text-4);
  margin-right: 6px;
}

/* ---------- 语音输入按钮 ---------- */
.mic-btn {
  flex: none;
  width: 40px;
  height: 38px;
  border: 1px solid var(--border-soft);
  border-radius: 12px;
  background: var(--panel-2);
  color: var(--text-2);
  font-size: 16px;
  cursor: pointer;
  display: grid;
  place-items: center;
}

.mic-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}

.mic-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.mic-btn.on {
  background: var(--danger-tint);
  border-color: var(--danger-ink);
}

.mic-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--danger);
  animation: mic-pulse 1s ease-in-out infinite;
}

.mic-hint {
  font-size: 11px;
  color: var(--text-3);
}

@keyframes mic-pulse {
  50% {
    transform: scale(1.5);
    opacity: 0.5;
  }
}

.plain {
  white-space: pre-wrap;
}

.cursor {
  display: inline-block;
  color: var(--accent);
  animation: blink 0.9s steps(1) infinite;
}

@keyframes blink {
  50% {
    opacity: 0;
  }
}

/* markdown（回复完成后渲染） */
.md :is(p, ul, ol, pre, blockquote) {
  margin: 0 0 6px;
}

.md :is(p, ul, ol, blockquote):last-child {
  margin-bottom: 0;
}

.md ul,
.md ol {
  padding-left: 18px;
}

.md code {
  font-family: var(--font-mono);
  font-size: 12.5px;
  background: var(--panel-deep);
  border-radius: 4px;
  padding: 1px 5px;
}

.msg.bot .md code {
  background: var(--panel-deep);
}

.msg.user .md code,
.msg.user code {
  background: rgba(255, 255, 255, 0.25);
}

.md pre {
  background: var(--code-bg);
  color: var(--code-ink);
  border-radius: 10px;
  padding: 10px 12px;
  overflow-x: auto;
}

.md pre code {
  background: transparent;
  padding: 0;
  color: inherit;
}

.md blockquote {
  border-left: 3px solid var(--accent);
  padding-left: 10px;
  color: var(--text-2);
}

.md a {
  color: var(--accent);
}

.md h1,
.md h2,
.md h3 {
  font-size: 14px;
  margin: 4px 0 6px;
}

/* ---------- 历史抽屉 ---------- */
.history {
  position: absolute;
  top: 8px;
  right: 10px;
  width: 250px;
  max-height: 70%;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 10px 28px var(--accent-shadow);
  overflow: hidden;
  z-index: 5;
}

.history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 8px 8px 14px;
  border-bottom: 1px solid var(--border-soft);
}

.history-head b {
  font-size: 13px;
}

.history-list {
  overflow-y: auto;
  scrollbar-width: none;
  padding: 6px;
}

.history-empty {
  padding: 14px;
  text-align: center;
  color: var(--text-4);
  font-size: 12px;
}

.history-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 8px;
  border-radius: 8px;
  cursor: pointer;
}

.history-item:hover {
  background: var(--panel-hover, var(--panel-2));
}

.history-item.on {
  background: var(--accent-tint);
}

.hi-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.hi-title {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi-time {
  font-size: 11px;
  color: var(--text-4);
}

.hi-del {
  border: none;
  background: transparent;
  color: var(--text-4);
  font-size: 14px;
  cursor: pointer;
  padding: 0 4px;
  border-radius: 6px;
}

.hi-del:hover {
  color: var(--danger-ink);
  background: var(--danger-tint);
}

/* ---------- 输入区 ---------- */
.composer {
  flex: none;
  display: flex;
  gap: 8px;
  align-items: flex-end;
  padding: 10px 12px 12px;
  background: var(--panel);
  border-top: 1px solid var(--border-soft);
}

.composer textarea {
  flex: 1;
  resize: none;
  font: inherit;
  font-size: 13.5px;
  line-height: 1.5;
  padding: 9px 12px;
  border-radius: 12px;
  border: 1px solid var(--border-soft);
  background: var(--panel-2);
  color: var(--text);
  max-height: 144px;
  outline: none;
}

.composer textarea:focus {
  border-color: var(--accent);
}

.composer textarea::placeholder {
  color: var(--text-4);
}

.composer textarea:disabled {
  opacity: 0.6;
}

.send-btn,
.stop-btn {
  flex: none;
  border: none;
  border-radius: 12px;
  padding: 9px 16px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.send-btn {
  background: var(--accent);
  color: var(--accent-ink);
  box-shadow: 0 3px 10px var(--accent-shadow);
}

.send-btn:hover:not(:disabled) {
  background: var(--accent-strong);
}

.send-btn:disabled {
  opacity: 0.45;
  cursor: default;
  box-shadow: none;
}

.stop-btn {
  background: var(--panel-deep);
  color: var(--text-2);
}

.stop-btn:hover {
  background: var(--border-soft);
  color: var(--text);
}

button.primary {
  border: none;
  border-radius: 10px;
  padding: 7px 18px;
  background: var(--accent);
  color: var(--accent-ink);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  box-shadow: 0 3px 10px var(--accent-shadow);
}
</style>
