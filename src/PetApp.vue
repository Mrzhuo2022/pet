<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { availableMonitors, currentMonitor, getCurrentWindow, primaryMonitor } from '@tauri-apps/api/window';
import { LogicalSize, PhysicalPosition } from '@tauri-apps/api/dpi';
import { PetStage, PAD_X, PAD_BOTTOM } from './pet/PetStage';
import type { MotionFeedback } from './pet/motionText';
import { PointerManager } from './pet/pointer';
import { MusicListener, type BeatReaction } from './pet/musicListener';
import { playRemindSound } from './pet/remindSound';
import { REMIND_FALLBACK_LINES, type RemindKind } from './pet/reminders';
import { FlingController } from './pet/fling';
import { FollowController } from './pet/follow';
import { voiceBus, setSoundVolume } from './pet/voiceBus';
import { PetStateMachine } from './pet/stateMachine';
import { WanderController } from './pet/wander';
import { groundY } from './pet/ground';
import { feedSentenceBuffer, sentenceBubbleMs } from './pet/chatBubble';
import { subscribeChatStream } from './pet/chatStream';
import { sfx, babbleDurationMs, stopBabble, setPan } from './pet/sfx';
import { speakLine } from './pet/speech';

/** 每只桌宠的声线高度：petId 稳定散列到 0.90–1.25（同宠永远同声线，不同宠音区不同） */
function petVoicePitch(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return 0.9 + ((h % 9) / 9) * 0.35;
}
import { loadPackList, loadSettings, resolveUrl, timeSlot, type AiPreset, type AppSettings, type BeatAction, type BeatStyle, type PetInfo, type PetpackAnimation } from './pet/petpack';
import { resolvePersona } from './pet/chatPersona';
import type { PetState, SemanticAction } from './pet/types';
import {
  isVisibleOnWorkAreas,
  recoverWindowPosition,
  type ScreenRect,
} from './pet/windowGeometry';

const win = getCurrentWindow();
const petId = win.label;
const error = ref('');
const el = ref<HTMLDivElement | null>(null);
const stage = new PetStage();
const machine = new PetStateMachine();
const pointer = new PointerManager(stage);
let wander: WanderController | null = null;
let pressed = false;
let moved = false;
let downX = 0;
let downY = 0;
let lockPosition = false;
let roamEnabled = true;
let soundEnabled = true;
let bubbleEnabled = true;
/** AI 聊天开关（双击弹输入条的前提；chat_send 侧还有 Rust 二次把关） */
let chatEnabled = true;
let flingEnabled = true;
let gazeEnabled = true;
/** 打字反应开关（per-pet，默认关） */
let typingEnabled = false;
let lastTypingNudge = 0;
/** 音乐节拍（per-pet 开关 + 全局灵敏度）：系统环回/麦克风 → beat.ts → 弹簧点头 */
let musicEnabled = false;
/** 节拍动作：nod = 只律动；random = 随机；其余 = 皮肤 animations 的键 */
let beatAction: BeatAction = 'nod';
/** 节拍律动部位：auto / head / body */
let beatStyle: BeatStyle = 'auto';
let reactSense = 5;
let musicListener: MusicListener | null = null;
/** 锁定正拍计数（每 8 拍触发一次节拍动作） */
let beatCount = 0;

function applyMusicListener(): void {
  // 隐藏/不可见时不监听：麦克风回退的 getUserMedia 流与环回解码都不该在后台跑（隐私+功耗）；
  // 恢复可见时由活动节拍（syncRenderActivity）按设置重建
  const want = musicEnabled && stage.ready && renderVisible && !document.hidden && !destroyed;
  if (want && !musicListener) {
    const ml = new MusicListener(reactSense);
    musicListener = ml;
    ml.onBeat = onBeatReaction;
    // 首选系统音频环回（Rust WASAPI，Wallpaper Engine 式）；不可用回退麦克风。
    // 回调里校验 ml 仍是当前实例：启动是异步的，期间用户可能已关闭音乐（musicListener 置空）
    void invoke('music_loop_start')
      .then(() => {
        if (musicListener === ml) return ml.startLoopback();
      })
      .catch(() => {
        if (musicListener === ml) void ml.start();
      });
  } else if (want && musicListener) {
    musicListener.setSense(reactSense);
  } else if (!want && musicListener) {
    musicListener.stop();
    musicListener = null;
    beatCount = 0;
  }
}

/** 随机节拍动作：排除待机/走路/拖拽/睡觉这些"状态类"动画 */
function randomBeatAction(): SemanticAction | null {
  const anims = stage.packContext?.manifest.animations;
  if (!anims) return null;
  const keys = (Object.keys(anims) as SemanticAction[]).filter(
    (k) => k !== 'idle' && k !== 'walk' && k !== 'drag' && k !== 'sleep',
  );
  return keys.length ? keys[Math.floor(Math.random() * keys.length)]! : null;
}

/** 节拍反应：每拍律动；选了节拍动作时每 8 拍额外播一次 */
function onBeatReaction(h: BeatReaction): void {
  if (document.hidden || sleeping || pointer.dragging || machine.state === 'walk') return;
  const s = Math.min(1, h.strength);
  const pulse = 0.8 + (h.locked ? 1.0 : 0.6) * s;
  // 用户选定的部位优先；head 不可用时降级到 body，仍不行才退回很轻的整体弹动
  let handled = stage.beatNod(pulse, beatStyle);
  if (!handled && beatStyle === 'head') handled = stage.beatNod(pulse, 'body');
  if (!handled) stage.nudge(0.6 + 0.5 * s);
  if (!h.locked || beatAction === 'nod') return;
  beatCount = (beatCount + 1) % 8;
  // 只在空闲、没在聊天/思考/播单次动作时插播，避免打断正在进行的反应
  if (beatCount !== 0 || chatActive || agentThinking || machine.state !== 'idle') return;
  if (stage.playingOneShot()) return;
  const anims = stage.packContext?.manifest.animations;
  const key = beatAction === 'random' ? randomBeatAction() : (beatAction as SemanticAction);
  // 皮肤没配该动作就只律动：不要走 play() 的 idle 回退，否则等于每 8 拍重播待机
  if (!anims || !key || !anims[key]) return;
  // 强制单次：精灵皮肤常把 click/done 定义成循环帧，不强制会停在动作帧回不来
  stage.play(key, { oneShot: true });
}

// ---------- 提醒系统（Rust 调度 → pet-remind 事件 → 头顶卡片 + 点击确认） ----------
interface RemindActive {
  kind: RemindKind;
  memo: string;
  time: string;
  slot: string;
  text: string;
}
const remindCurrent = ref<RemindActive | null>(null);
const remindCardPos = ref({ left: 0, top: 0 });
let remindQueue: RemindActive[] = [];
/** 刚确认完的静默期：避免确认点击连点把队列瞬间清空 */
let remindConfirmUntil = 0;
let remindPosTimer: number | null = null;

const REMIND_TITLES: Record<RemindKind, string> = {
  alarm: '闹钟',
  pill: '吃药提醒',
  water: '喝水提醒',
  todo: '待办提醒',
};
/** 头顶卡片图标（内联 SVG，遵守无 emoji 规范） */
const REMIND_ICONS: Record<RemindKind, string> = {
  alarm: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="13" r="7"/><path d="M12 10v3.5l2.5 1.5"/><path d="M5 3 2.5 5.5M19 3l2.5 2.5"/></svg>',
  pill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3.5" y="9" width="17" height="7.5" rx="3.75" transform="rotate(-25 12 12.7)"/><path d="M9.7 8.1l4.6 9.2"/></svg>',
  water: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3.5c3.5 4.2 6 7.4 6 10.4A6 6 0 0 1 6 13.9c0-3 2.5-6.2 6-10.4z"/></svg>',
  todo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5l2 2 3.5-3.5"/><path d="M13 6.5h7"/><path d="M4 15.5l2 2 3.5-3.5"/><path d="M13 15.5h7"/></svg>',
};
const remindIcon = computed(() => (remindCurrent.value ? REMIND_ICONS[remindCurrent.value.kind] : ''));
const remindTitle = computed(() => {
  const it = remindCurrent.value;
  if (!it) return '';
  const base = REMIND_TITLES[it.kind];
  if (it.kind === 'alarm' && it.time) return `${base} · ${it.time}`;
  return base;
});
const remindMemo = computed(() => {
  const it = remindCurrent.value;
  if (!it) return '';
  return it.kind === 'todo' && it.text ? it.text : it.memo;
});
let followEnabled = false;
let groundEnabled = true;
/** 当前服装：0 = 模型默认，i = manifest.outfits[i-1]（右键菜单换装） */
let outfitIndex = 0;
let walkSpeedCss = 55;
let volume = 0.6;
let bubbleMs = 2600;
// ---------- 全局手感参数（global-prefs-changed 热更新） ----------
/** 抛掷重力（物理 px/s²），任务栏模式落地手感 */
let gravity = 3000;
/** 反弹恢复系数：撞墙/落地弹跳强度 */
let bounceRestitution = 0.45;
/** 触发抛掷的最低松手速度（物理 px/s） */
let flingMinSpeed = 220;
/** 待机闲聊最短间隔（秒，实际随机到 ~4.25 倍） */
let ambientIntervalSec = 40;
let scaleSetting = 1;
let renderVisible = true;
let activityBusy = false;
let activityTimer: number | null = null;
/** 服装自愈同步定时器：事件偶发丢失时 2s 内自动补上 */
let outfitSyncTimer: number | null = null;
/** 无边框窗口装饰回归的自愈定时器（比活动节拍更快，压短边框闪现时长） */
let frameHealTimer: number | null = null;
let unlisteners: UnlistenFn[] = [];
/** 组件已卸载：onMounted 是长异步（reloadPack 大模型可达数秒），关键 await 后复查，过期不再注册/启动 */
let destroyed = false;
/** 本次按下/拖拽所播动作的反馈（台词与语音同条），松开时用于气泡联动 */
let clickFb: MotionFeedback | null = null;
let dragFb: MotionFeedback | null = null;
// ---------- 双击摸头 / 长按说话 ----------
const DOUBLE_TAP_MS = 350;
/** 原地按住多久开始录音（双击摸头仍是双击；长按早已从「摸头」改成「按住说话」） */
const LONG_PRESS_MS = 800;
/** 最近一次"点一下没拖"的松手时刻（双击判定基准） */
let lastTapAt = 0;
let longPressTimer: number | null = null;
// ---------- 跟随鼠标（空闲时慢慢走向光标） ----------
const FOLLOW_DEADZONE_CSS = 56;
/** 抛掷自然停下后跟随的冷却：立刻走回去会让"甩出去"形同虚设，且来回拉扯闪烁 */
const FOLLOW_FLING_COOLDOWN_MS = 4_000;
let follow: FollowController | null = null;
/** 跟随最近一次落位（去重冗余 setPosition 用） */
let followLastX = Number.NaN;
let followLastY = Number.NaN;
/** 抛掷落地后跟随的冷却截止时刻（用户主动交互立即解除） */
let followCooldownUntil = 0;
/** 松手收尾进行中（取状态→抛掷/落地的窗口）：期间跟随让位，避免抢跑拉扯 */
let releaseBusy = false;
/** 抛掷落地/贴地停稳后待显示的台词（松手时只出声效，停在最终位置再出气泡） */
let pendingQuote: MotionFeedback | null = null;
const fling = new FlingController(
  (x, y) => void win.setPosition(new PhysicalPosition(x, y)),
  () => {
    follow?.invalidateFrame();
    // 落地后跟随冷却一会：立刻走回去会让"甩出去"形同虚设；用户一点击即解除
    followCooldownUntil = performance.now() + FOLLOW_FLING_COOLDOWN_MS;
    stage.suppressHitToggle = false;
    void (async () => {
      if (groundEnabled) await settleGround();
      else void saveWindowState();
      // 兜底：没触过地（无重力滑行中途未撞下边界）时，停在终点再显示台词
      if (pendingQuote) {
        const quote = pendingQuote;
        pendingQuote = null;
        showFeedbackBubble(quote);
      }
    })();
  },
  () => {
    // 任务栏模式重力抛掷的第一次触地弹跳：台词就在落点出现（不等到完全停稳）
    if (!groundEnabled || !pendingQuote) return;
    const quote = pendingQuote;
    pendingQuote = null;
    showFeedbackBubble(quote);
  },
);

/** 外部停止滑行（抓取/锁定/重置/隐藏）：待显示的落地台词一并作废 */
function stopFling(): void {
  fling.stop();
  stage.suppressHitToggle = false;
  pendingQuote = null;
}
/** 待机闲聊：空闲时每隔一阵随机播一条动作+语音+气泡 */
let ambientEnabled = true;
let ambientTimer: number | null = null;
// ---------- 休眠（深度待机 2 分钟后播 sleep 绑定，任何交互唤醒） ----------
let sleeping = false;
let sleepCheckTimer: number | null = null;
/** 睡觉呼噜循环（2.6–3.8s 一次，wake/隐藏即停） */
let snoreTimer: number | null = null;
// ---------- 悬停表情（指针停留 > 2s 应用 hover 绑定，离开恢复） ----------
let hoverSince = 0;
let hoverApplied = false;
const HOVER_MS = 2_000;
/** 其他窗口（另一只桌宠/编辑器）最近发声的截止时刻：闲聊避让用 */
let foreignVoiceUntil = 0;
const FOREIGN_VOICE_HOLD_MS = 10_000;
// ---------- AI 聊天联动（阶段 3：LLM 流式回复驱动动画/口型/气泡） ----------
/** 本宠 LLM 流式请求进行中（thinking → speaking） */
let chatActive = false;
/** 当前消费的生成代次：旧流迟到的 delta/done 不能污染新一轮 */
let chatRunId: number | null = null;
/** 当前聊天轮所属会话（chat-start 带入；chatStream 按会话过滤 delta/工具事件） */
let chatSessionId: number | null = null;
/** agent 任务思考中（task-start → task-done）：思考气泡占用期间闲聊/反馈让位 */
let agentThinking = false;
/** 首个 delta 已到达（已播 speaking；之前是 thinking 待机） */
let chatSpeakStarted = false;
/** 气泡句流缓冲（chatBubble.ts 切句的尾巴） */
let chatSentenceBuf = '';
/** 聊天结束后闲聊再让位一小会 */
let chatQuietUntil = 0;
const CHAT_QUIET_AFTER_MS = 3_000;
/** 其他桌宠的聊天气泡占用截止（墙钟 Date.now 时基，跨窗口一致）：
 *  气泡窗口全桌宠共享，一只在聊时其他宠的台词/闲聊必须让位 */
let foreignBubbleUntil = 0;
/** 口型脉冲节流（15Hz 上限） */
let chatLastPulse = 0;
const CHAT_PULSE_MIN_MS = 67;
/** TTS 朗读开关（LlmPrefs.ttsEnabled 热更） */
let ttsEnabled = false;
/** 闲聊接入 AI（LlmPrefs.llmAmbient 热更）：待机闲聊台词由模型现编 */
let llmAmbient = false;
/** 本宠最近说过的 AI 闲聊（喂回提示词防重复） */
const recentAmbientLines: string[] = [];
/** 语音识别引擎与可用性（长按/快捷键说话用）：引擎来自全局设置，模型状态来自 asr_local_status */
let asrEngine: 'cloud' | 'local' = 'cloud';
let llmEnabled = false;
let apiKeySet = false;
let localModelInstalled = false;
/** 最近一次语音发送的时刻：发送前校验失败（runId 为空的 chat-error）要靠它判断该不该在气泡里提示 */
let voiceSentAt = 0;

function i16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// ---------- 长按/快捷键说话（按住录音实时出字，松开发送） ----------
interface VoiceHold {
  engine: 'local' | 'cloud';
  sessionId?: number;
  ctx?: AudioContext;
  node?: ScriptProcessorNode;
  stream: MediaStream;
  recorder?: MediaRecorder;
  chunks?: Blob[];
  feedTimer?: number;
  partialTimer?: number;
  partialBusy: boolean;
}
let voiceHold: VoiceHold | null = null;
/** startVoiceHold 在途标志：getUserMedia/会话启动 await 期间 voiceHold 尚未赋值，入口防重入 */
let voiceHoldStarting = false;
/** 录音代次：finish/cancel 递增作废在途 start，旧 start 恢复后复查代次并自行清理已获取的流/节点 */
let voiceHoldGen = 0;
/** AI 人设预设（闲聊 persona 解析用） */
const aiPresets = ref<AiPreset[]>([]);
let aiPresetsLoaded = false;
/** 本窗口桌宠的完整配置（闲聊 persona 解析用；pet-changed 时更新） */
let currentPetInfo: PetInfo | null = null;
let audioCtx: AudioContext | null = null;
/** TTS 口型代次：最新一条接管口型；旧语音的 tick/收尾不得误关新语音的口型 */
let ttsGen = 0;
/** 在途 TTS 的收尾函数（每条语音独立）：卸载时统一停 rAF、断开音频节点 */
const ttsCleanups = new Set<() => void>();

/** 广播「本窗口开始了一条语音」：user=true（点击/拖拽）会让其他窗口让路并停声 */
function announceVoice(user: boolean): void {
  void emit('voice-start', { from: petId, user });
}

/** TTS 朗读用的纯文本：剥 markdown 记号，跳过代码块（念代码没有意义） */
function stripMarkdownForSpeech(md: string): string {
  const noCode = md.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  return noCode
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // 图片
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接只念文字
    .replace(/^[#>\-*+]+\s*/gm, ' ') // 标题/引用/列表记号
    .replace(/[*_~]{1,3}([^*_~]*)[*_~]{1,3}/g, '$1') // 粗斜体/删除线
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------- AI 聊天联动（阶段 3） ----------

/** 流式 delta 到达：口型脉冲 + 气泡句流（首个 delta 起播 speaking） */
function feedChatDelta(delta: string): void {
  if (!chatSpeakStarted) {
    chatSpeakStarted = true;
    stage.play('speaking');
  }
  const now = performance.now();
  if (now - chatLastPulse >= CHAT_PULSE_MIN_MS) {
    // 节拍密度：CJK 每字一拍、拉丁数字约半拍，映射到口型峰值
    let beats = 0;
    for (const ch of delta) {
      if (/[\u4e00-\u9fff\u3040-\u30ff\u3001-\u303f\uff01-\uff5e]/.test(ch)) beats += 1;
      else if (/[a-zA-Z0-9]/.test(ch)) beats += 0.55;
    }
    if (beats > 0) {
      chatLastPulse = now;
      stage.mouthPulse(Math.min(1, 0.55 + Math.min(beats, 4) * 0.12));
    }
  }
  chatSentenceBuf += delta;
  const { sentences, rest } = feedSentenceBuffer(chatSentenceBuf);
  chatSentenceBuf = rest;
  for (const s of sentences) {
    if (bubbleEnabled) enqueueChatSentence(s);
  }
}

// ---------- 聊天句队列播放（流式产出快于阅读速度，逐句替换会来不及看） ----------
/** 待播聊天句；积压后新句并入最后一句（成块展示，内容不丢），单块有字数上限 */
const chatBubbleQueue: Array<{ text: string; dur: number }> = [];
let chatBubblePlaying = false;
/** 提前结束当前句展示期的回调：新一轮对话开始/出错时调用，旧播放器不再占着展示位 */
let chatPlayWake: (() => void) | null = null;
/** 播放代次：被打断后旧播放器醒来直接退出，不再做「播完收起/换思考气泡」的收尾 */
let chatPlayGen = 0;
/** 合并后的单块上限（字）：气泡窗只有 5 行左右，再长读不完还会被裁掉 */
const CHAT_MERGE_MAX_CHARS = 90;
/** 待播积压到这个条数后不再按字数另起一句，而是继续并入最后一句：
 * 超长回答的展示总时长要有上限，否则几十句各读几秒，走动和闲聊会被闸门挡住好几分钟 */
const CHAT_QUEUE_MAX = 6;

/** 把一句聊天句排进播放队列：保证每句展示满阅读期，句间换字不闪窗 */
function enqueueChatSentence(s: string): void {
  const last = chatBubbleQueue[chatBubbleQueue.length - 1];
  // 积压超过 2 句时并入最后一句（成块展示，内容不丢）；单块有字数上限，
  // 但积压过多时继续并入——宁可块大一点，也不让回答播上几分钟
  const mergeable =
    chatBubbleQueue.length >= CHAT_QUEUE_MAX || last.text.length + s.length <= CHAT_MERGE_MAX_CHARS;
  if (last && chatBubbleQueue.length >= 2 && mergeable) {
    last.text += s;
    last.dur = Math.min(10_000, Math.max(last.dur, sentenceBubbleMs(last.text, bubbleMs)));
  } else {
    chatBubbleQueue.push({ text: s, dur: sentenceBubbleMs(s, bubbleMs) });
  }
  void playChatBubbles();
}

function clearChatBubbleQueue(): void {
  chatBubbleQueue.length = 0;
}

/** 打断当前句的展示期（调用方负责决定接下来显示什么：思考气泡 / 错误提示 / 收起） */
function interruptChatPlayback(): void {
  chatPlayGen++;
  chatPlayWake?.();
}

/** 串行播放队列：每句展示满阅读期，窗口常驻（句间只换字）；播完自动收起 */
async function playChatBubbles(): Promise<void> {
  if (chatBubblePlaying) return;
  chatBubblePlaying = true;
  const gen = chatPlayGen;
  try {
    while (chatBubbleQueue.length > 0) {
      const item = chatBubbleQueue.shift()!;
      const shownAt = performance.now();
      if (bubbleEnabled) {
        // 打字机展示期 = 逐字期 + 阅读期；noTimer：收起时机由本播放器控制（句间换字不闪窗）
        const dur = Math.min(12_000, babbleDurationMs(item.text) + sentenceBubbleMs(item.text, bubbleMs));
        void showBubble(item.text, dur, false, true, true);
        // TTS 开启时配音由朗读承担，不叠动物语（同"有配音不叠拟声"规则）
        if (!(ttsEnabled && soundEnabled)) void speakLine(item.text);
        // 守卫期精确覆盖到本句展示期结束：反馈台词/闲聊/其他桌宠一律让位
        chatQuietUntil = Math.max(chatQuietUntil, performance.now() + dur + 400);
        void emit('chat-bubble-hold', { petId, until: Date.now() + dur + 400 });
        item.dur = dur;
      }
      const remain = item.dur - (performance.now() - shownAt);
      if (remain > 0) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, remain);
          chatPlayWake = () => {
            window.clearTimeout(timer);
            resolve();
          };
        });
        chatPlayWake = null;
        // 被新一轮对话/出错打断：展示位已由调用方接管，这里不做任何收尾
        if (gen !== chatPlayGen) return;
      }
    }
    // 播完：聊天还在进行（工具轮/模型还在想）就换回思考气泡，否则收起最后一句
    if (gen !== chatPlayGen) return;
    if (chatActive) {
      if (bubbleEnabled) void showBubble('', undefined, true);
    } else if (bubbleVisible) {
      hideBubble();
    }
  } finally {
    // 被打断的旧播放器也要把「播放中」放下来：中断只可能来自事件回调（晚于这里的微任务），
    // 此刻不会有更新的播放器在跑；不放的话新句子永远排不进来，走动也会被闸门一直挡着
    chatBubblePlaying = false;
    chatPlayWake = null;
  }
}

/** 聊天结束（完成/取消/出错）：口型归零、解除走动抑制、闲聊让位一小会 */
function chatEnd(): void {
  chatActive = false;
  chatRunId = null;
  chatSessionId = null;
  chatSpeakStarted = false;
  chatSentenceBuf = '';
  stage.mouthOff();
  // 精灵皮肤的 speaking/thinking 多是循环帧：没人把它切回 idle 就会一直循环下去
  // （Live2D 的动作播完由库自己回待机，不必重播）
  if (stage.packContext?.manifest.engine === 'sprite' && !stage.playingOneShot()) stage.play('idle');
  // 散步/跟随的恢复由 wander 的查询式闸门自动完成（chatActive 翻 false 即放行）
  // 3s 兜底之上保留更长的守卫（尾句/最后一句的显示期由 show 侧动态抬升）
  chatQuietUntil = Math.max(chatQuietUntil, performance.now() + CHAT_QUIET_AFTER_MS);
  // 排队的提醒不用在这里补泵：上面刚设了 3s 守卫期，现在泵必然被挡回；
  // 1s 活动节拍里的 pumpRemind 会在守卫期过后把积压的提醒补上
}

/**
 * 对话在场：AI 聊天进行中，或回复句队列还在播（done 后队列可能还要播几十秒），
 * 以及读完后的小守卫期。期间不开走/不跟随——machine 进 walk 会 hideBubble()，
 * 走起来就把还没读完的回答掐掉了（用户实测「对话被走动打断/气泡没显示完整就消失」）。
 */
function chatPresenceBusy(): boolean {
  return chatActive || chatBubblePlaying || chatBubbleQueue.length > 0 || performance.now() < chatQuietUntil;
}

// ---------- 提醒卡片（头顶常驻，点击桌宠确认） ----------

function remindBubbleText(it: RemindActive): string {
  const pool = stage.packContext?.manifest.remindLines?.[it.kind]?.before;
  const lines = pool?.length ? pool : REMIND_FALLBACK_LINES[it.kind].before;
  const line = lines[Math.floor(Math.random() * lines.length)];
  if (line) return line;
  // 皮肤与缺省池都为空：用结构化信息兜底
  if (it.kind === 'todo' && it.text) return it.text;
  if (it.kind === 'pill' && it.memo) return it.memo;
  if (it.kind === 'alarm' && it.memo) return it.memo;
  return '到点了';
}

/** 弹出下一条提醒（聊天让位、上一条确认间隔、已隐藏时延后） */
function pumpRemind(): void {
  if (remindCurrent.value || remindQueue.length === 0) return;
  if (chatActive || !!voiceHold || agentThinking || performance.now() < chatQuietUntil) return;
  if (performance.now() < remindConfirmUntil) return;
  const it = remindQueue.shift()!;
  remindCurrent.value = it;
  updateRemindCardPos();
  playRemindSound(it.kind, soundEnabled ? volume : 0, true);
  void showBubble(remindBubbleText(it), Math.max(bubbleMs, 3000));
}

/** 点击桌宠 = 确认提醒：after 台词 + 打卡回传，1600ms 后放下一条 */
function confirmRemind(): void {
  const it = remindCurrent.value;
  if (!it) return;
  remindCurrent.value = null;
  remindConfirmUntil = performance.now() + 1600;
  const pool = stage.packContext?.manifest.remindLines?.[it.kind]?.after;
  const lines = pool?.length ? pool : REMIND_FALLBACK_LINES[it.kind].after;
  void showBubble(lines[Math.floor(Math.random() * lines.length)] ?? '好哒', bubbleMs);
  if (it.kind === 'pill') void invoke('remind_taken', { slot: it.slot }).catch(() => {});
  window.setTimeout(pumpRemind, 1600);
}

function updateRemindCardPos(): void {
  const t = stage.visibleTop();
  const l = stage.visibleLeft();
  const r = stage.visibleRight();
  const w = el.value?.clientWidth ?? 360;
  if (t == null || l == null || r == null) {
    remindCardPos.value = { left: w / 2, top: 120 };
    return;
  }
  remindCardPos.value = { left: (l + r) / 2, top: Math.max(96, t - 12) };
}

/**
 * 长按/快捷键说话：按住开始录音（实时识别的文字进气泡），松开发送。
 * 本地引擎走流式会话（边说边出字）；云端引擎整段录完再识别（气泡显示思考点）。
 */
async function startVoiceHold(): Promise<void> {
  if (voiceHold || voiceHoldStarting || chatActive) return;
  if (!chatEnabled) {
    // 聊天已关时 chat_send 会被 Rust 拒绝，但那要等录完、识别完才报：在入口就说清楚
    if (bubbleEnabled) void showBubble('（这只桌宠的对话已关闭，可在设置 → 桌宠设置里打开）');
    return;
  }
  // 引擎与可用性判定：local 需模型已下载，否则回退 cloud；cloud 需 LLM 配置+key
  const wantLocal = asrEngine === 'local';
  let engine: 'local' | 'cloud' = asrEngine;
  if (engine === 'local' && !localModelInstalled) engine = 'cloud';
  if (engine === 'cloud' && (!llmEnabled || !apiKeySet)) {
    if (bubbleEnabled) {
      void showBubble(
        wantLocal
          ? '（本地语音模型还没准备好：设置 → AI 对话 → 识别引擎里下载）'
          : '（语音识别还没配置：设置 → AI 对话里下载本地模型或配 API）',
      );
    }
    return;
  }
  voiceHoldStarting = true;
  const gen = ++voiceHoldGen;
  sleeping = false;
  stage.sleeping = false;
  stage.noteActivity(true);
  wander?.interrupt();
  machine.set('idle');
  stage.play('thinking');
  announceVoice(true);
  if (bubbleEnabled) void showBubble('', undefined, true); // 倾听中（思考点）
  sfx.play('listenStart');
  // 在途资源登记：被 finish/cancel 作废代次后，各 await 复查并由此清理（不发送、不动气泡——
  // 气泡已由 finish/cancel 收起，迟到的清理不得误杀新气泡）
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let node: ScriptProcessorNode | null = null;
  let feedTimer: number | undefined;
  let sessionId: number | undefined;
  let recorder: MediaRecorder | null = null;
  const abort = (): void => {
    if (feedTimer !== undefined) window.clearInterval(feedTimer);
    node?.disconnect();
    stream?.getTracks().forEach((t) => t.stop());
    void ctx?.close().catch(() => {});
    if (sessionId !== undefined) {
      void invoke('asr_local_session_cancel', { sessionId }).catch(() => {});
    }
    if (recorder) {
      try {
        recorder.onstop = null;
        recorder.stop();
      } catch {
        /* 未开始/已停 */
      }
    }
  };
  try {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { sampleRate: 16000 } as MediaTrackConstraints,
    });
    stream = mic;
    if (gen !== voiceHoldGen) {
      abort();
      return;
    }
    if (engine === 'local') {
      const sid = await invoke<number>('asr_local_session_start').catch(() => -1);
      if (sid >= 0) sessionId = sid;
      if (gen !== voiceHoldGen) {
        abort();
        return;
      }
      if (sid < 0) throw new Error('会话启动失败');
      ctx = new AudioContext({ sampleRate: 16000 });
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (e) => {
        if (!voiceHold || voiceHold.sessionId !== sid) return;
        const f = e.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) {
          pcm[i] = Math.max(-32768, Math.min(32767, f[i] * 32767));
        }
        void invoke('asr_local_session_feed', { sessionId: sid, pcmBase64: i16ToBase64(pcm) }).catch(() => {});
      };
      // 源连到静音增益再出目的地：ScriptProcessor 需要图中有拉取才工作，且避免回声
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute);
      mute.connect(ctx.destination);
      ctx.resume();
      const source = ctx.createMediaStreamSource(mic);
      source.connect(node);
      feedTimer = window.setInterval(() => {
        void invoke<{ text: string } | null>('asr_local_session_partial', { sessionId: sid })
          .then((r) => {
            // 部分结果实时替换倾听气泡文字（同 gen 流程内，不闪窗）
            if (r?.text) void showBubble(r.text, undefined, false, true);
          })
          .catch(() => {});
      }, 900);
      voiceHold = { engine: 'local', sessionId: sid, ctx, node, stream: mic, feedTimer, partialBusy: false };
    } else {
      const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      recorder = new MediaRecorder(mic, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.start();
      voiceHold = { engine: 'cloud', stream: mic, recorder, chunks, partialBusy: false };
    }
  } catch (e) {
    abort();
    if (gen === voiceHoldGen) {
      voiceHold = null;
      hideBubble();
      if (bubbleEnabled) void showBubble(`（麦克风不可用：${micErrorText(e)}）`);
    }
  } finally {
    // 代次已被 finish/cancel 推进时标志归它们管（可能已有新一轮 start 在途），不得误清
    if (gen === voiceHoldGen) voiceHoldStarting = false;
  }
}

/** 麦克风错误 → 用户看得懂的一句话（原始异常是 NotAllowedError: Permission denied 这种英文） */
function micErrorText(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return '麦克风权限被拒，请在系统设置里允许应用使用麦克风';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '没有找到可用的麦克风';
  if (name === 'NotReadableError') return '麦克风被其他程序占用';
  return '暂时用不了，再试一次';
}

/** 语音发送没发出去时的短提示（聊天窗未必开着，不能只靠它报错） */
function voiceSendErrorText(code: string): string {
  if (code === 'busy') return '（我还在回答上一条，等我说完再叫我～）';
  if (code === 'not-enabled') return '（这只桌宠的对话已关闭）';
  if (code === 'no-api-key' || code === 'not-configured') return '（还没配置 AI 对话：设置 → AI 对话）';
  return '（消息没发出去，再试一次？）';
}

/** 聊天出错的气泡话术：按错误码给一句能看懂的（聊天窗里有完整原因） */
function chatFailedText(code: string): string {
  if (code === 'request-failed') return '（联系不上 AI，稍后再试试）';
  if (code === 'db-error') return '（记忆出了点问题，没想成…）';
  if (code === 'empty-response') return '（我一时不知道说什么好…）';
  return '（思考失败了…）';
}

/** 松开/快捷键松开：结束录音 → 最终文本 → 直接发送 */
async function finishVoiceHold(): Promise<void> {
  const hold = voiceHold;
  if (!hold) {
    // start 还在途（麦克风/会话未就绪）：作废代次并收起倾听气泡，
    // 在途 start 恢复后复查代次，自行清理已获取的流/节点，不再置 voiceHold
    if (voiceHoldStarting) {
      voiceHoldGen++;
      voiceHoldStarting = false;
      sfx.play('listenEnd');
      hideBubble();
    }
    return;
  }
  voiceHold = null;
  sfx.play('listenEnd');
  if (hold.engine === 'local') {
    if (hold.feedTimer !== undefined) window.clearInterval(hold.feedTimer);
    hold.node?.disconnect();
    hold.stream.getTracks().forEach((t) => t.stop());
    void hold.ctx?.close();
    const sessionId = hold.sessionId!;
    const r = await invoke<{ text: string } | null>('asr_local_session_finish', { sessionId }).catch(() => null);
    const text = r?.text?.trim();
    if (text) {
      void sendVoiceText(text);
    } else {
      hideBubble();
      if (bubbleEnabled) void showBubble('（没听清，再说一次？）');
    }
  } else {
    const recorder = hold.recorder!;
    recorder.onstop = () => {
      hold.stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(hold.chunks ?? [], { type: recorder.mimeType || 'audio/webm' });
      if (blob.size < 1200) {
        hideBubble();
        if (bubbleEnabled) void showBubble('（没听清，再说一次？）');
        return;
      }
      void (async () => {
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const text = await invoke<{ text: string }>('asr_transcribe', {
          audioBase64: btoa(bin),
          mime: blob.type || 'audio/webm',
        })
          .then((r) => r.text.trim())
          .catch(() => '');
        if (text) {
          void sendVoiceText(text);
        } else {
          hideBubble();
          if (bubbleEnabled) void showBubble('（没听清，再说一次？）');
        }
      })();
    };
    recorder.stop();
  }
}

/** 松手取消（拖拽打断/隐藏/卸载）：录音作废不发送 */
function cancelVoiceHold(): void {
  const hold = voiceHold;
  if (!hold) {
    // 在途 start 同样作废：隐藏/卸载后麦克风与轮询不得残留
    if (voiceHoldStarting) {
      voiceHoldGen++;
      voiceHoldStarting = false;
      sfx.play('listenEnd');
      hideBubble();
    }
    return;
  }
  voiceHold = null;
  sfx.play('listenEnd');
  if (hold.engine === 'local') {
    if (hold.feedTimer !== undefined) window.clearInterval(hold.feedTimer);
    hold.node?.disconnect();
    hold.stream.getTracks().forEach((t) => t.stop());
    void hold.ctx?.close();
    if (hold.sessionId !== undefined) {
      void invoke('asr_local_session_cancel', { sessionId: hold.sessionId }).catch(() => {});
    }
  } else {
    try {
      hold.recorder!.onstop = null;
      hold.recorder!.stop();
    } catch {
      /* 已停 */
    }
    hold.stream.getTracks().forEach((t) => t.stop());
  }
  hideBubble();
}

/** 语音文本直接发送（与对话钮/聊天窗同一会话，chat-start 思考气泡接管） */
async function sendVoiceText(text: string): Promise<void> {
  const persona = await resolvePersona(currentPetInfo, aiPresets.value).catch(() => undefined);
  const sessionId = Number(localStorage.getItem(`petinput-session-${petId}`)) || null;
  const nowLocal = new Date().toLocaleString('zh-CN', { hour12: false });
  voiceSentAt = performance.now();
  try {
    await invoke('chat_send', {
      args: { petId: petId, sessionId, text, persona: persona ?? null, nowLocal },
    });
  } catch {
    // 命令本身被拒（参数类错误）：不会有 chat-error 事件，给个提示别让语音凭空消失
    voiceSentAt = 0;
    if (bubbleEnabled) void showBubble(voiceSendErrorText('send-failed'));
  }
}

/**
 * TTS 朗读回复（可选叠加）：合成 mp3(base64) → data URL 播放，
 * 音频频谱驱动口型（真同步，覆盖打字节拍假同步）。失败静默降级纯文字。
 */
async function speakTts(text: string): Promise<void> {
  if (!ttsEnabled || !soundEnabled || !text.trim()) return;
  try {
    const r = await invoke<{ audioBase64: string }>('tts_speak', { text });
    const audio = new Audio(`data:audio/mp3;base64,${r.audioBase64}`);
    audio.volume = Math.min(1, Math.max(0, volume));
    // 频谱口型：媒体元素接进 AudioContext（只能接一次，每条 TTS 新建元素）
    audioCtx ??= new AudioContext();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const src = audioCtx.createMediaElementSource(audio);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    analyser.connect(audioCtx.destination);
    // 每条语音独立的 rAF 句柄与收尾：接管口型前递增代次（playElement 会 pause 上一条），
    // 旧语音的 tick 只清理自己，不得置零新句柄或误关新语音的口型
    const gen = ++ttsGen;
    let raf = 0;
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      ttsCleanups.delete(cleanup);
      // 断开频谱节点并释放媒体资源：否则节点随朗读次数线性累积
      try {
        src.disconnect();
        analyser.disconnect();
      } catch {
        /* AudioContext 已关闭 */
      }
      audio.removeAttribute('src');
      audio.load();
      if (gen === ttsGen) stage.mouthOff();
    };
    ttsCleanups.add(cleanup);
    // 收尾监听先于 play 挂上：data URL 解码失败等早期 error 也不漏（漏了节点就永久挂着）
    audio.addEventListener('ended', cleanup, { once: true });
    audio.addEventListener('error', cleanup, { once: true });
    voiceBus.playElement(audio);
    announceVoice(false);
    stage.play('speaking');
    await audio.play().catch(() => {});
    if (cleaned) return; // play 期间已出错/被收尾：不再起 tick
    const data = new Uint8Array(analyser.frequencyBinCount);
    const tick = (): void => {
      raf = 0;
      // 被 voiceBus 互斥 pause（新语音/点击音效接管）时 ended 不会来：这里也要收尾
      if (audio.paused || audio.ended) {
        cleanup();
        return;
      }
      analyser.getByteFrequencyData(data);
      // 人声能量区（约 2–6kHz）均值 → 开合幅度
      const from = Math.floor(data.length * 0.09);
      const to = Math.floor(data.length * 0.3);
      let sum = 0;
      for (let i = from; i < to; i++) sum += data[i]!;
      const avg = sum / Math.max(1, to - from);
      stage.setMouthOpen(Math.min(1, (avg / 140) * 1.15));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  } catch {
    // TTS 失败静默降级：文字照常（聊天窗有全文）
  }
}

/** Live2D 动作语音由库的 SoundManager 出声：同步到设置（全局音量 + 本桌宠音效开关）。
 *  SoundManager 经 voiceBus 惰性注入（cubism4 模块不能静态引入，见 voiceBus.ts 注释） */
function applySoundVolume(): void {
  setSoundVolume(soundEnabled ? volume : 0);
}

const BUBBLE_W = 320;
const BUBBLE_H = 120;
let bubbleVisible = false;
/** showBubble 在途或已显示：hideBubble 据此取消尚未完成的显示（竞态防护） */
let bubbleShowing = false;
/** 递增代数：显示在途时又发生 hide/新 show，旧一次的后半段发现代数不符即放弃 */
let bubbleShowGen = 0;
let bubbleReady = false;
let lastBubbleText: string | null = null;
let lastBubbleThinking = false;
let lastBubbleTypewriter = false;
let lastBubbleStyle: { theme?: string; accent?: string } = {};
let pendingBubble: string | null = null;
let bubbleTimer: number | null = null;

/** 气泡样式来自当前皮肤包（manifest.bubble），随文本一起发给气泡窗口 */
function bubbleStyle(): { theme?: string; accent?: string } {
  const b = stage.packContext?.manifest.bubble;
  if (!b) return {};
  return { theme: b.theme, accent: b.accent };
}

function sendBubbleText(text: string, thinking = false, typewriter = false): void {
  lastBubbleText = text;
  lastBubbleThinking = thinking;
  lastBubbleTypewriter = typewriter;
  lastBubbleStyle = bubbleStyle();
  void emit('bubble-text', { text, thinking, typewriter, ...lastBubbleStyle });
}

function hideBubble(): void {
  stopBabble(); // 拟声跟气泡同寿命：气泡收起/被接管时，没读完的动物语立刻收声
  if (bubbleTimer !== null) {
    window.clearTimeout(bubbleTimer);
    bubbleTimer = null;
  }
  if (!bubbleShowing) return;
  bubbleShowing = false;
  bubbleVisible = false;
  bubbleShowGen++; // 作废在途的 showBubble：其后半段发现代数不符即放弃
  void invoke('hide_bubble', { owner: petId }).catch(() => {});
}

/** 气泡锚点：永远头顶显示（贴屏顶就钳回屏内，宁可遮挡不做翻位）。
 *  水平居中基准用**角色实际像素轮廓**（alpha 扫描，与对话钮同款）——
 *  尾巴正好指着脑袋中轴 */
async function bubbleAnchorPos(): Promise<{ x: number; y: number }> {
  const [sf, outer, size, mon] = await Promise.all([
    win.scaleFactor(),
    win.outerPosition(),
    win.outerSize(),
    currentMonitor().catch(() => null),
  ]);
  const contentTop = stage.visibleTop() ?? 0;
  const visL = stage.visibleLeft() ?? PAD_X;
  const visR = stage.visibleRight() ?? size.width / sf - PAD_X;
  const bw = Math.round(BUBBLE_W * sf);
  const bh = Math.round(BUBBLE_H * sf);
  const cx = outer.x + Math.round(((visL + visR) / 2) * sf);
  // 纵向下限取所在显示器工作区的顶边，而不是 0：副屏在主屏上方时坐标为负，
  // 钳到 0 会把气泡拉到主屏顶部、离桌宠很远。
  // workArea 本身就是物理像素（与 outer/size 同一坐标系，wander/ground/openPetInput 都这么用）：
  // 再乘一次缩放的话，150% 缩放的副屏上顶边被放大 1.5 倍，气泡被压到屏幕底部甚至跑出屏幕
  const area = mon?.workArea;
  const top = area?.position.y ?? 0;
  const x = cx - Math.round(bw / 2);
  return {
    // 横向同样钳到工作区：桌宠贴屏缘时气泡不被切掉
    x: area ? Math.min(Math.max(x, area.position.x), area.position.x + area.size.width - bw) : x,
    y: Math.max(top, outer.y + Math.round(contentTop * sf) - bh - Math.round(8 * sf)),
  };
}

/** 双击桌宠 → 弹出对话钮（主对话入口）。按钮态贴身（104×54），
 *  按**角色实际像素轮廓**锚定（模型画布常带透明边距，按窗口边缘锚会离角色很远）：
 *  垂直对齐身体中心，水平贴轮廓右侧、出屏翻左侧——气泡固定头顶零重叠 */
const PETINPUT_W = 104;
const PETINPUT_H = 54;
async function openPetInput(): Promise<void> {
  try {
    const [sf, outer, size, mon] = await Promise.all([
      win.scaleFactor(),
      win.outerPosition(),
      win.outerSize(),
      currentMonitor(),
    ]);
    const area = mon?.workArea;
    const iw = Math.round(PETINPUT_W * sf);
    const ih = Math.round(PETINPUT_H * sf);
    const gap = Math.round(2 * sf);
    // 角色像素轮廓（窗口内 CSS 坐标；alpha 缓存未就绪时退窗口几何）
    const bodyLeft = stage.visibleLeft() ?? 0;
    const bodyRight = stage.visibleRight() ?? size.width / sf;
    const bodyTop = stage.visibleTop() ?? size.height / sf / 4;
    const bodyBottom = stage.visibleBottom() ?? size.height / sf;
    // 垂直：身体中心；水平：贴轮廓右侧优先，出屏翻左侧
    let y = outer.y + Math.round(((bodyTop + bodyBottom) / 2) * sf) - Math.round(ih / 2);
    let x = outer.x + Math.round(bodyRight * sf) + gap;
    if (area && x + iw > area.position.x + area.size.width) {
      x = outer.x + Math.round(bodyLeft * sf) - gap - iw;
    }
    // 左右都放不下（角色贴屏缘）：退到脚下，贴底再退头顶
    if (area && (x < area.position.x || x + iw > area.position.x + area.size.width)) {
      x = outer.x + Math.round((size.width - iw) / 2);
      y = outer.y + size.height + gap;
      if (area && y + ih > area.position.y + area.size.height) {
        y = Math.max(area.position.y, outer.y + Math.round(bodyTop * sf) - ih - gap);
      }
    }
    if (area) {
      x = Math.min(Math.max(x, area.position.x), area.position.x + area.size.width - iw);
      y = Math.min(Math.max(y, area.position.y), area.position.y + area.size.height - ih);
    }
    await invoke('show_pet_input', { x, y, owner: petId });
  } catch {
    // 输入条打不开就算了，不声张
  }
}

async function showBubble(
  text: string,
  durationMs?: number,
  thinking = false,
  noTimer = false,
  typewriter = false,
): Promise<void> {
  const gen = ++bubbleShowGen;
  bubbleShowing = true;
  try {
    const pos = await bubbleAnchorPos();
    if (gen !== bubbleShowGen) return;
    // 先广播文本再显示窗口：气泡窗口常驻、监听器早已就绪，显示出来时就是新文案；
    // 若先显窗后发文本，上一条气泡的旧文案会闪现一瞬
    sendBubbleText(text, thinking, typewriter);
    if (!bubbleReady) pendingBubble = text;
    await invoke('show_bubble', { x: pos.x, y: pos.y, owner: petId });
    if (gen !== bubbleShowGen) {
      // 显示期间被 hide/新 show 取代：仅当没有更新的一次在途或可见时才补一手隐藏，
      // 否则会误杀新气泡
      if (!bubbleShowing && !bubbleVisible) {
        void invoke('hide_bubble', { owner: petId }).catch(() => {});
      }
      return;
    }
    bubbleVisible = true;
    if (bubbleTimer !== null) window.clearTimeout(bubbleTimer);
    if (thinking) {
      // 思考中气泡：不按句时长收起，安全兜底 30s（正常会被首句/完成/错误取代）
      bubbleTimer = window.setTimeout(() => {
        bubbleTimer = null;
        hideBubble();
      }, 30_000);
      return;
    }
    if (noTimer) return; // 队列播放：生命周期由播放器管理（句间换字不闪窗）
    // 模型自带 TextDuration 时优先用它的时长（与语音同步），否则用全局设置
    const ms = Math.min(10_000, Math.max(800, Math.round(durationMs ?? bubbleMs)));
    bubbleTimer = window.setTimeout(() => {
      bubbleTimer = null;
      hideBubble();
    }, ms);
  } catch {
    // Bubble failure must not interrupt pet interaction.
    if (gen === bubbleShowGen) {
      bubbleShowing = false;
      // 本地状态要和真实窗口一致：bubbleVisible 仍是 true 的话，之后的 hideBubble 会在
      // 「没有在途显示」处提前返回，再也不发 hide_bubble，气泡卡在上一次的文案上
      if (bubbleVisible) {
        bubbleVisible = false;
        void invoke('hide_bubble', { owner: petId }).catch(() => {});
      }
    }
  }
}

/**
 * 动作反馈拆成两半：
 * - 音效半边：无动作语音时回退 clickSounds 随机（ambient 不播）；
 * - 台词半边（气泡）：松手后桌宠还会移动（落地/滑行）时延迟到停稳再调，
 *   让台词出现在最终位置而不是松手点（跟随式气泡在 WebView2 上会闪）。
 */
function playFeedbackSound(fb: MotionFeedback | null | undefined, ambient = false): void {
  const ctx = stage.packContext;
  const inter = ctx?.manifest.interactions;
  if (ambient || !soundEnabled || fb?.sound || !inter?.clickSounds?.length) return;
  const pick = inter.clickSounds[Math.floor(Math.random() * inter.clickSounds.length)]!;
  voiceBus.play(resolveUrl(pick, ctx!.baseUrl), volume);
  announceVoice(true);
}

function showFeedbackBubble(fb: MotionFeedback | null | undefined): void {
  const inter = stage.packContext?.manifest.interactions;
  const motionTextOn = inter?.motionText !== false;
  if (!bubbleEnabled) return;
  // 聊天气泡独占：本宠流式期间/刚聊完的缓冲期内、录音倾听中 / agent 任务思考中
  // （思考点气泡占着展示位），以及**别的桌宠**正在用气泡显示聊天回答时——
  // 气泡窗口全桌宠共享，Hiyori 的点击台词曾把 ATRI 的聊天回答顶掉。
  // 动作与语音照常，只让出展示位
  if (
    chatActive ||
    !!voiceHold ||
    agentThinking ||
    performance.now() < chatQuietUntil ||
    Date.now() < foreignBubbleUntil
  )
    return;
  let text: string | undefined;
  let dur: number | undefined;
  if (fb?.text && motionTextOn) {
    text = fb.text;
    dur = fb.durationMs;
  } else if (inter?.clickTexts?.length) {
    text = inter.clickTexts[Math.floor(Math.random() * inter.clickTexts.length)]!;
  }
  if (!text) return;
  // 台词统一打字机；拟声只在无配音时叠：有皮肤配音/TTS 时配音就是桌宠的声音，
  // 再叠动物语会两股声音打架（同 Coopanion 规则）。展示期取"打字+阅读"与配音时长的较大者
  const twDur = Math.min(12_000, babbleDurationMs(text) + sentenceBubbleMs(text, bubbleMs));
  void showBubble(text, Math.max(twDur, dur ?? 0), false, false, true);
  if (!(fb?.sound && soundEnabled)) void speakLine(text);
}

function playMotionFeedback(fb: MotionFeedback | null | undefined, ambient = false): void {
  playFeedbackSound(fb, ambient);
  showFeedbackBubble(fb);
}

/** 绑定是否可用：sprite 看帧序列；live2d 有动作组或仅表情（hover 用）都算 */
function bindingUsable(b: PetpackAnimation | undefined): boolean {
  if (!b) return false;
  return stage.packContext?.manifest.engine === 'sprite'
    ? !!b.frames?.length
    : !!b.motion || !!b.expression;
}

/**
 * 休眠检查（2s 一次）：深度待机且皮肤配了 sleep 绑定 → 播入睡动作，
 * 气泡收起、眼神跟随暂停、闲聊顺延；计时被任何交互刷新后自动唤醒。
 */
function checkSleep(): void {
  if (sleeping) {
    if (!stage.deepIdle) wake();
    return;
  }
  if (!bindingUsable(stage.packContext?.manifest.animations.sleep)) return;
  if (stage.ready && !document.hidden && renderVisible && stage.deepIdle) {
    // 先把眼神收回正中（sleeping 置位后 focusCenter 会被挡住），否则睡姿里眼睛一直斜着
    stage.focusCenter();
    sleeping = true;
    stage.sleeping = true;
    hideBubble();
    // PetStage.play 在 sleeping 时不刷新活动计时：否则两秒后的下一拍 deepIdle 变回 false，
    // 刚睡着就被自己唤醒（实际表现是每两分钟打盹两秒）
    stage.play('sleep');
    startSnore();
  }
}

function wake(): void {
  if (!sleeping) return;
  sleeping = false;
  stage.sleeping = false;
  stopSnore();
  stage.play('idle');
}

/** 睡觉呼噜：2.6–3.8s 随机一次低通噪声（隐藏/失焦时静默跳过，醒来即停） */
function startSnore(): void {
  if (snoreTimer !== null) return;
  const tick = (): void => {
    snoreTimer = null;
    if (!sleeping || !renderVisible || document.hidden) return;
    sfx.play('snore');
    snoreTimer = window.setTimeout(tick, 2_600 + Math.random() * 1_200);
  };
  snoreTimer = window.setTimeout(tick, 1_800 + Math.random() * 1_000);
}

function stopSnore(): void {
  if (snoreTimer !== null) {
    window.clearTimeout(snoreTimer);
    snoreTimer = null;
  }
}

/** 立体声声像：窗口中心相对所在显示器的横向位置（-1 左 … 1 右）→ sfx.setPan。
 *  直接用活动拍已拉到的位置/尺寸/显示器数据计算，不另发 IPC */
function applyPan(
  position: { x: number; y: number },
  size: { width: number; height: number },
  areas: ScreenRect[],
): void {
  const cx = position.x + size.width / 2;
  const cy = position.y + size.height / 2;
  const mon = areas.find(
    (a) => cx >= a.x && cx < a.x + a.width && cy >= a.y && cy < a.y + a.height,
  );
  if (!mon) return; // 窗口不在已知显示器内（离屏）：维持上一次声像
  setPan(((cx - mon.x) / mon.width) * 2 - 1);
}

/** 悬停表情节拍（1s 一次）：停留超 2s 应用 hover 绑定，离开恢复默认表情/待机 */
function hoverTick(): void {
  if (!stage.ready || sleeping) return;
  if (pressed || pointer.dragging) {
    hoverSince = 0;
    if (hoverApplied) removeHover();
    return;
  }
  if (stage.hovered) {
    if (hoverSince === 0) {
      hoverSince = performance.now();
    } else if (!hoverApplied && performance.now() - hoverSince > HOVER_MS) {
      if (bindingUsable(stage.packContext?.manifest.animations.hover)) {
        hoverApplied = true;
        stage.play('hover');
      } else {
        // 无绑定不再重试，直到指针离开再进入
        hoverSince = performance.now();
      }
    }
  } else {
    if (hoverApplied) removeHover();
    hoverSince = 0;
  }
}

function removeHover(): void {
  if (!hoverApplied) return;
  hoverApplied = false;
  stage.resetExpression();
  // 精灵引擎的 hover 帧是循环序列，必须显式播回 idle——但只在确实空闲时：
  // 走动中指针离开会把 walk 换成 idle（桌宠原地滑行），单击反应刚起手也会被截断
  if (stage.packContext?.manifest.engine === 'sprite') {
    if (machine.state === 'idle' && !stage.playingOneShot()) stage.play('idle');
  }
}

/**
 * 待机闲聊：空闲且可见时隔 60–330s 随机播一条 idle 绑定的动作。
 * 语音随动作出声（音量已同步设置），台词走气泡；悬停/拖拽/走动时顺延。
 * 有时段问候（timeGreetings）时优先播当前时段的条目。
 */
function scheduleAmbient(): void {
  if (ambientTimer !== null) {
    window.clearTimeout(ambientTimer);
    ambientTimer = null;
  }
  if (!ambientEnabled) return;
  // AI 闲聊比死文案更"吵"（真人感台词）且每次都是真实调用：节奏放慢 4 倍并拉宽随机档
  const llmSlow = llmAmbient && aiPresetsLoaded ? 4 : 1.5;
  const delay = ambientIntervalSec * 1000 * llmSlow * (1 + Math.random() * 2.25);
  ambientTimer = window.setTimeout(() => {
    ambientTimer = null;
    const busy =
      !renderVisible ||
      document.hidden ||
      sleeping ||
      stage.hovered ||
      machine.state !== 'idle' ||
      !stage.ready ||
      voiceBus.busy || // 本窗口还有语音在播：不打断，顺延下一轮
      chatActive || // 正在思考/说话（AI 聊天）
      !!voiceHold || // 正在听用户说话（长按/快捷键）：倾听气泡别被闲聊顶掉
      agentThinking || // agent 任务思考中：思考气泡别被闲聊顶掉
      performance.now() < chatQuietUntil || // 刚聊完：稍等再闲聊
      performance.now() < foreignVoiceUntil || // 别的窗口刚说过话：稍等再聊
      Date.now() < foreignBubbleUntil; // 别的桌宠正用气泡显示聊天回答：整轮闲聊跳过
    if (!busy) {
      const greet = stage.packContext?.manifest.timeGreetings?.[timeSlot(new Date().getHours())];
      // 闲聊接入 AI：台词由模型按时间/人设现编（动作绑定不变）；失败回退皮肤自带文案
      if (llmAmbient && aiPresetsLoaded) {
        void (async () => {
          const persona = await resolvePersona(currentPetInfo, aiPresets.value).catch(() => undefined);
          const line = await invoke<{ text: string } | null>('ambient_line', {
            args: {
              persona: persona ?? null,
              nowLocal: new Date().toLocaleString('zh-CN', { hour12: false }),
              recent: recentAmbientLines,
              hour: new Date().getHours(),
            },
          }).catch(() => null);
          // 条件复查：等待期间可能开始聊天/录音/agent 任务/入睡/被隐藏/被交互
          if (
            !line?.text ||
            chatActive ||
            !!voiceHold ||
            agentThinking ||
            sleeping ||
            document.hidden ||
            machine.state !== 'idle' ||
            stage.hovered
          )
            return;
          // 记入最近说过（防重复，喂给下一次生成的上下文）
          recentAmbientLines.push(line.text);
          if (recentAmbientLines.length > 6) recentAmbientLines.shift();
          const fb2 =
            (greet?.motion ? stage.playBinding(greet, undefined, { sound: true }) : undefined) ??
            stage.play('idle', { sound: true });
          if (fb2?.sound) announceVoice(false);
          // 台词换成 LLM 现编文案（动作/语音保持绑定原样；无可用动作则纯气泡）
          const fb: MotionFeedback = fb2
            ? { ...fb2, text: line.text, durationMs: undefined }
            : { action: 'idle', group: 'idle', index: -1, text: line.text };
          playMotionFeedback(fb, true);
        })();
      } else {
        const fb =
          (greet?.motion ? stage.playBinding(greet, undefined, { sound: true }) : undefined) ??
          stage.play('idle', { sound: true });
        if (fb?.sound) announceVoice(false);
        if (fb?.text || stage.packContext?.manifest.interactions?.clickTexts?.length) {
          playMotionFeedback(fb, true);
        }
      }
    }
    scheduleAmbient();
  }, delay);
}

async function reloadPack(preferredId?: string, resize = true): Promise<void> {
  // 皮肤/轮廓变了：地面补偿缓存作废（立刻 + 稍后 alpha 缓存重刷新后再作废一次）
  invalidateGroundGap();
  const packs = await loadPackList().catch(() => []);
  if (!packs.length) {
    error.value = '没有可用的皮肤包';
    return;
  }
  const target = packs.find((p) => p.id === preferredId) ?? packs[0];
  try {
    await stage.loadPack(target);
    error.value = '';
  } catch (e) {
    // 皮肤损坏降级：换上列表里的其他包（内置包兜底），不让桌宠变成空白窗
    const fallback = packs.find((p) => p.id !== target.id);
    if (!fallback) {
      error.value = `皮肤加载失败：${e}`;
      return;
    }
    try {
      await stage.loadPack(fallback);
      error.value = `「${target.name}」加载失败，已临时使用「${fallback.name}」`;
    } catch (e2) {
      error.value = `皮肤加载失败：${e2}`;
    }
  }
  stage.setOutfit(outfitIndex);
  invalidateGroundGap();
  if (resize) {
    // 窗口尺寸只由缩放决定（natural × scale + PAD）：皮肤的自然尺寸变了窗口必须跟着重设，
    // 否则新皮肤会被旧窗口裁掉或留一片空白。首次加载（窗口还没定尺寸）由调用方按设置缩放
    wander?.interrupt();
    await applyScale(scaleSetting);
    if (groundEnabled) void settleGround();
  }
}

async function applyScale(next: number): Promise<void> {
  const s = Math.min(3, Math.max(0.2, next));
  scaleSetting = s;
  const { w, h } = stage.natural;
  await win.setSize(
      new LogicalSize(Math.round(w * s + PAD_X * 2), Math.round(h * s + PAD_BOTTOM)),
    );
  // 窗口尺寸变了：跟随缓存的窗口几何作废（否则 2s 内下一拍按旧的 pos/w/h 算，出现一帧回跳）
  follow?.invalidateFrame();
  // 窗口尺寸变了：地面补偿作废（画布经 ResizeObserver 异步重排，稍后再作废一次）
  invalidateGroundGap();
  window.setTimeout(invalidateGroundGap, 600);
  // 窗口/DPI 可能变化：跟随的运动参数按新 scale 重算
  void syncFollowMotion();
}

async function saveWindowState(): Promise<void> {
  try {
    const [o, size, mon] = await Promise.all([win.outerPosition(), win.outerSize(), currentMonitor()]);
    let anchor: { display: string; fx: number; fy: number } | null = null;
    if (mon) {
      const wa = mon.workArea;
      const f = (v: number, origin: number, span: number, winSpan: number): number => {
        const denom = Math.max(1, span - winSpan);
        return Math.min(1, Math.max(0, (v - origin) / denom));
      };
      anchor = {
        display: mon.name ?? '',
        fx: f(o.x, wa.position.x, wa.size.width, size.width),
        fy: f(o.y, wa.position.y, wa.size.height, size.height),
      };
    }
    await invoke('save_pet_state', { id: petId, x: o.x, y: o.y, scale: scaleSetting, anchor });
  } catch {
    // The settings file may be unavailable while closing.
  }
}

async function monitorWorkAreas(): Promise<ScreenRect[]> {
  return (await monitorAreasNamed()).map((m) => m.area);
}

/** 显示器工作区（带名字，锚点匹配用）；primary 排最前 */
async function monitorAreasNamed(): Promise<{ name: string; area: ScreenRect }[]> {
  // 显示器拓扑几乎不变：5s 内复用缓存，省掉每秒两次枚举显示器的 IPC
  const now = performance.now();
  if (areasCache && now - areasCache.at < AREAS_TTL_MS) return areasCache.named;
  const [primary, monitors] = await Promise.all([primaryMonitor(), availableMonitors()]);
  const named = [primary, ...monitors]
    .filter((m) => m !== null)
    .map((m) => ({
      name: m.name ?? '',
      area: {
        x: m.workArea.position.x,
        y: m.workArea.position.y,
        width: m.workArea.size.width,
        height: m.workArea.size.height,
      },
    }));
  areasCache = { at: now, areas: named.map((n) => n.area), named };
  return named;
}

/** 工作区缓存（显示器热插拔最多 5s 后感知） */
let areasCache: { at: number; areas: ScreenRect[]; named: { name: string; area: ScreenRect }[] } | null = null;
const AREAS_TTL_MS = 5000;

async function restoreWindowPosition(pet: PetInfo): Promise<void> {
  const named = await monitorAreasNamed();
  const areas = named.map((n) => n.area);
  const size = await win.outerSize();
  const fallback = areas[0];
  // 锚点优先：按名字找原显示器（找不到退主屏），在工作区内按归一化位置还原
  let target: { x: number; y: number } | null = null;
  if (pet.anchor?.display) {
    const m = named.find((n) => n.name === pet.anchor!.display) ?? named[0];
    if (m) {
      target = {
        x: m.area.x + Math.round(pet.anchor.fx * Math.max(0, m.area.width - size.width)),
        y: m.area.y + Math.round(pet.anchor.fy * Math.max(0, m.area.height - size.height)),
      };
    }
  }
  if (!target) {
    target = {
      x: pet.x ?? (fallback ? fallback.x + fallback.width - size.width - 32 : 120),
      y: pet.y ?? (fallback ? fallback.y + fallback.height - size.height - 32 : 120),
    };
  }
  const recovered = recoverWindowPosition(target.x, target.y, size.width, size.height, areas);
  await win.setPosition(new PhysicalPosition(recovered.x, recovered.y)).catch(() => {});
  follow?.invalidateFrame(); // 窗口被外部移动：跟随缓存的几何作废
  if (recovered.changed || pet.x == null || pet.y == null) await saveWindowState();
  // 任务栏模式：启动即贴地（记忆的 y 可能悬空）
  await settleGround();
}

// ---------- 显示器拓扑变化 → 按锚点重放位置（热插拔/改分辨率） ----------
let lastMonitorSig = '';

async function checkMonitorTopology(): Promise<void> {
  // 交互中不抢位置；拖拽/抛掷/走动/松手收尾结束后由下一次拓扑检查自然补上
  if (
    document.hidden ||
    pressed ||
    pointer.dragging ||
    fling.active ||
    releaseBusy ||
    machine.state === 'walk'
  )
    return;
  const named = await monitorAreasNamed();
  const sig = named.map((n) => `${n.name}:${n.area.x},${n.area.y},${n.area.width},${n.area.height}`).join('|');
  if (!lastMonitorSig) {
    lastMonitorSig = sig;
    return;
  }
  if (sig === lastMonitorSig) return;
  lastMonitorSig = sig;
  // 状态/拓扑检测的 IPC 窗口里可能刚好开走了：重读状态再判（as 断言绕开
  // TS 对同一 getter 的首次判定收窄），走着的让下一次节拍再补
  const st = machine.state as PetState;
  if (st === 'walk') return;
  await restoreWindowPosition(currentPetInfo!);
}

/**
 * 地面线的"脚底补偿"（逻辑 px）缓存：alpha 缓存随呼吸/待机动画每 400ms 刷新，
 * 可见底行会 ±1 档（4 逻辑 px）跳动。若落点与跟随各算各的线，桌宠会在几像素间
 * 来回拉扯（持续抖动/闪烁）。因此补偿只在皮肤/缩放变化时重算
 * （invalidateGroundGap），其余时刻全部复用同一条地面线。
 */
let groundGapLogical: number | null = null;

function invalidateGroundGap(): void {
  groundGapLogical = null;
}

/**
 * 任务栏模式的地面线（窗口左上角 y，物理 px）：workArea 底边即任务栏上沿，
 * 可见脚底（alpha 扫描；模型画布常自带脚下留白，固定内边距会悬空）踩在线上。
 * alpha 缓存暂不可用时退回底部内边距，等缓存就绪后由失效机制重取。
 */
function groundLineY(areaY: number, areaH: number, winH: number, sf: number): number {
  if (groundGapLogical === null) {
    const bottom = stage.visibleBottom();
    if (bottom != null) groundGapLogical = winH / sf - bottom;
  }
  const gap = groundGapLogical ?? PAD_BOTTOM;
  return groundY({ y: areaY, height: areaH }, winH) + Math.round(gap * sf);
}

/** 把窗口贴到地面线（x 不动）；返回是否真的移动了 */
async function applyGround(
  area: { position: { x: number; y: number }; size: { width: number; height: number } },
  winH: number,
  pos: { x: number; y: number },
  sf: number,
): Promise<boolean> {
  const gy = groundLineY(area.position.y, area.size.height, winH, sf);
  if (gy === pos.y) return false;
  // 台词气泡有跟随节拍，落地时会跟着桌宠走，不再吞台词
  follow?.invalidateFrame();
  await win.setPosition(new PhysicalPosition(pos.x, gy));
  return true;
}

/** 任务栏模式落地：取一次窗口状态贴地（幂等），移动了则保存位置 */
async function settleGround(): Promise<void> {
  if (!groundEnabled) return;
  try {
    const [monitor, size, pos, sf] = await Promise.all([
      currentMonitor(),
      win.outerSize(),
      win.outerPosition(),
      win.scaleFactor(),
    ]);
    if (!monitor) return;
    // 抛掷落在地面线上时 applyGround 不动窗口；落点无论如何都要持久化
    await applyGround(monitor.workArea, size.height, pos, sf);
    await saveWindowState();
  } catch {
    // 窗口状态暂时拿不到就不吸
  }
}

function updateWanderEnabled(): void {
  wander?.setEnabled(roamEnabled && renderVisible);
}

/** 跟随的运动参数换算成物理像素下发（启动/步速变化/DPI 变化时调用） */
async function syncFollowMotion(): Promise<void> {
  const sf = await win.scaleFactor().catch(() => 1);
  follow?.setMotion(walkSpeedCss * sf, FOLLOW_DEADZONE_CSS * sf);
}

async function syncRenderActivity(): Promise<void> {
  if (activityBusy) return;
  if (document.hidden) {
    renderVisible = false;
    stage.setPaused(true);
    updateWanderEnabled();
    applyMusicListener(); // 隐藏即停音乐监听（麦克风/环回解码不后台跑）
    return;
  }
  activityBusy = true;
  try {
    const [position, size, areas] = await Promise.all([
      win.outerPosition(),
      win.outerSize(),
      monitorWorkAreas(),
    ]);
    const visible = isVisibleOnWorkAreas(position.x, position.y, size.width, size.height, areas);
    if (visible !== renderVisible) {
      renderVisible = visible;
      stage.setPaused(!visible);
      updateWanderEnabled();
      applyMusicListener(); // 可见性变化：停掉/按设置重建音乐监听
      // 睡着时被隐藏又回来：呼噜循环接着打
      if (visible && sleeping) startSnore();
    }
    // 立体声声像随位置走（1s 节拍足够，setPan 内部还有平滑）
    applyPan(position, size, areas);
    // 隐藏期间积压的提醒回到可见时补泵（此前只靠下一条提醒事件/确认点击触发，会永久滞留）
    if (visible) pumpRemind();
  } catch {
    // Keep the previous activity state while the window is changing visibility.
  } finally {
    activityBusy = false;
  }
}

/** onMounted 长异步的卸载复查：已销毁则清掉监听并返回 true，调用处提前退出。
 *  覆盖「卸载后才 push 进数组」的迟到监听；unlisten 幂等（Rust 侧按 id retain），重复调用无害 */
function mountedAborted(): boolean {
  if (!destroyed) return false;
  unlisteners.forEach((u) => u());
  unlisteners = [];
  return true;
}

onMounted(async () => {
  if (!el.value) return;
  // 这两个监听必须在任何 await 之前注册：
  // - bubble-ready：气泡窗口启动时的 ready 重试只有 600ms×5，大模型（吉雅 121MB）
  //   加载数秒，等加载完再注册就永远收不到 → bubbleReady 恒 false → 文本发不出去
  // - voice-start：跨窗口语音互斥（用户点击优先，闲聊避让）
  unlisteners.push(
    await listen('bubble-ready', () => {
      bubbleReady = true;
      if (pendingBubble) {
        const text = pendingBubble;
        pendingBubble = null;
        sendBubbleText(text, lastBubbleThinking, lastBubbleTypewriter);
      } else if (bubbleVisible && lastBubbleText) {
        // 气泡窗口（重新）就绪后补发当前文本：覆盖文本早于监听器挂载的竞态
        sendBubbleText(lastBubbleText, lastBubbleThinking, lastBubbleTypewriter);
      }
    }),
    await listen<{ from: string; user: boolean }>('voice-start', (e) => {
      if (e.payload.from === petId) return;
      foreignVoiceUntil = performance.now() + FOREIGN_VOICE_HOLD_MS;
      if (e.payload.user) {
        // 别的窗口开始了用户触发的语音（点击/拖拽/编辑器试播）：本窗口让路。
        // 但本宠正在显示聊天回答时只让声音、不收气泡——回答被打断就再也回不来了
        voiceBus.stopAll();
        if (!chatActive && !chatBubblePlaying) hideBubble();
      }
    }),
  );
  if (mountedAborted()) return;
  // 读设置失败 ≠ 没有配置：不能用默认值顶上继续跑，否则位置/缩放/各种开关全是假的
  // 还会被后续保存写回。这里直接把原因显示出来，等下次启动或用户处理。
  let settings: AppSettings;
  try {
    settings = await loadSettings();
  } catch (e) {
    error.value = `读取设置失败：${e}`;
    if (!destroyed) await win.show();
    return;
  }
  if (mountedAborted()) return;
  volume = settings.volume;
  bubbleMs = settings.bubbleMs;
  gravity = settings.gravity;
  bounceRestitution = settings.bounceRestitution;
  flingMinSpeed = settings.flingMinSpeed;
  ambientIntervalSec = settings.ambientIntervalSec;
  reactSense = settings.reactSense;
  sfx.setEnabled(settings.sfxEnabled);
  sfx.setVolume(settings.volume);
  sfx.setVoicePitch(petVoicePitch(petId)); // 每只桌宠自己的声线高度（变调拟声的基准音区）
  const pet = settings.pets.find((p) => p.id === petId);
  if (!pet) {
    error.value = `桌宠配置不存在：${petId}`;
    await win.show();
    return;
  }
  currentPetInfo = pet;
  aiPresets.value = settings.aiPresets;
  aiPresetsLoaded = true;
  asrEngine = settings.asrEngine === 'local' ? 'local' : 'cloud';
  lockPosition = pet.lockPosition;
  roamEnabled = pet.roamEnabled;
  soundEnabled = pet.soundEnabled;
  bubbleEnabled = pet.bubbleEnabled;
  chatEnabled = pet.chatEnabled;
  ambientEnabled = pet.ambientEnabled;
  flingEnabled = pet.flingEnabled;
  gazeEnabled = pet.gazeEnabled;
  stage.gazeEnabled = gazeEnabled;
  typingEnabled = pet.typingEnabled;
  musicEnabled = pet.musicEnabled;
  beatAction = pet.beatAction;
  beatStyle = pet.beatStyle;
  followEnabled = pet.followEnabled;
  groundEnabled = pet.groundEnabled;
  outfitIndex = pet.outfitIndex ?? 0;
  walkSpeedCss = pet.walkSpeed;
  applySoundVolume();
  scheduleAmbient();
  // 语音识别：本地模型的就绪状态（下载/删除后 Rust 会广播 asr-local-changed）
  void invoke<{ installed: boolean }>('asr_local_status')
    .then((st) => {
      localModelInstalled = !!st?.installed;
    })
    .catch(() => {});
  // LLM 配置：闲聊接入 AI 的初始开关、语音的云端可用性、TTS 开关（后续随 llm-prefs-changed 热更）
  void invoke<{ llmAmbient: boolean; enabled: boolean; apiKeySet: boolean; ttsEnabled: boolean }>(
    'get_llm_prefs',
  )
    .then((v) => {
      llmAmbient = v.llmAmbient;
      llmEnabled = v.enabled;
      apiKeySet = v.apiKeySet;
      ttsEnabled = v.ttsEnabled;
    })
    .catch(() => {});

  await stage.init(el.value);
  applyMusicListener();
  machine.onChange((st, prev) => {
    stage.setAnimating(st !== 'idle');
    if (st === 'walk') {
      stage.play('walk');
      hideBubble();
    }
    if (st === 'idle') {
      // 精灵引擎的 click/drag 常是循环帧，必须重播 idle 才能退出；
      // 但正在播单次（非循环）动作时不重播：onComplete 会经 back 自动回 idle，
      // 立刻重播会把 pat/pop 这类一次性反应截断。Live2D 不重播：
      // 避免刚播的反应动作（及其语音）被立刻叠上一条新随机动件
      // ——有 Idle 组的模型动作播完后库会自行恢复待机循环
      const replayIdle =
        prev === 'walk' ||
        (prev !== 'idle' &&
          stage.packContext?.manifest.engine !== 'live2d' &&
          !stage.playingOneShot());
      if (replayIdle) stage.play('idle');
      if (prev === 'walk') void saveWindowState();
    }
  });
  await reloadPack(pet.petpack ?? undefined, false); // 窗口尺寸紧接着按设置缩放统一设定
  if (mountedAborted()) return; // 大模型加载可达数秒：期间卸载则不再往下注册/启动
  stage.setOutfit(outfitIndex);
  await applyScale(pet.scale ?? 1);
  if (mountedAborted()) return;
  await restoreWindowPosition(pet);
  if (mountedAborted()) return;
  await win.setAlwaysOnTop(settings.alwaysOnTop).catch(() => {});
  await win.show();
  if (mountedAborted()) return;
  // 皮肤就绪（stage.ready）且窗口已显示：开机即开启的音乐节拍在这里建监听。
  // 上面 init 后那一次 applyMusicListener 时皮肤还没加载，必然不建；
  // 之后没有任何触发点的话，要等改一次设置才生效
  applyMusicListener();
  // 让 Rust 按“可见且开启”重算环回目标（show 已完成，这一拍读到的可见性是准的）
  void invoke('music_loop_sync').catch(() => {});

  pointer.start();
  wander = new WanderController(machine, stage, win, {
    enabled: roamEnabled,
    locked: pet.lockPosition,
    freq: pet.walkFreq,
    speed: pet.walkSpeed,
  });
  // 行为互斥闸门（查询式）：跟随开启 / 抛掷飞行 / 松手收尾 / AI 聊天 / agent 任务 /
  // 录音倾听 / 休眠期间一律不开新散步——排程、到点、散步的每一帧都会重查闸门，
  // 同一时刻最多只有一个行为在写窗口位置（两条轨迹交替 setPosition = 分身闪烁）。
  // 占用解除不需要逐处"记得解除"，被占用吞掉的到点会进短周期重试自动续上
  wander.setHoldGate(
    () =>
      followEnabled ||
      fling.active ||
      releaseBusy ||
      chatPresenceBusy() || // 聊天进行中/回复句队列播放中/读后守卫期（见函数注释）
      agentThinking ||
      sleeping ||
      !!voiceHold,
  );
  wander.start();
  follow = new FollowController(
    {
      canRun: () =>
        followEnabled &&
        !lockPosition &&
        !pressed &&
        !fling.active &&
        !releaseBusy &&
        !chatPresenceBusy() && // AI 聊天/回复句队列播放/读后守卫期：静止陪聊
        performance.now() >= followCooldownUntil &&
        renderVisible &&
        !document.hidden,
      getCursor: async () => {
        try {
          const c = await invoke<{ cursorX: number; cursorY: number }>('hit_context');
          return { x: c.cursorX, y: c.cursorY };
        } catch {
          return null;
        }
      },
      getFrame: async () => {
        try {
          const [monitor, size, pos, sf] = await Promise.all([
            currentMonitor(),
            win.outerSize(),
            win.outerPosition(),
            win.scaleFactor(),
          ]);
          if (!monitor) return null;
          const area = monitor.workArea;
          // 任务栏模式：y 方向范围压成一条地面线 → 跟随变成沿任务栏的纯水平走
          const groundTop = groundLineY(area.position.y, area.size.height, size.height, sf);
          return {
            minX: area.position.x,
            minY: groundEnabled ? groundTop : area.position.y,
            maxX: area.position.x + area.size.width - size.width,
            maxY: groundEnabled
              ? groundTop
              : area.position.y + area.size.height - size.height,
            x: pos.x,
            y: pos.y,
            w: size.width,
            h: size.height,
          };
        } catch {
          return null;
        }
      },
      apply: (x, y) => {
        // 步长不足 1px 时 Math.round 后坐标连续多帧相同：跳过冗余 setPosition
        //（同坐标高频 SetWindowPos 在 WebView2 上也可能触发重排）
        if (x === followLastX && y === followLastY) return;
        followLastX = x;
        followLastY = y;
        void win.setPosition(new PhysicalPosition(x, y));
      },
      onMoveStart: (dir) => {
        stage.setFacing(dir);
        if (machine.state !== 'walk') machine.set('walk');
      },
      onMoveStop: () => {
        if (machine.state === 'walk') machine.set('idle');
      },
      onCursorMoved: () => {
        if (sleeping) wake();
      },
    },
    { enabled: followEnabled, speed: walkSpeedCss },
  );
  follow.start();
  void syncFollowMotion();
  document.addEventListener('visibilitychange', syncRenderActivity);
  activityTimer = window.setInterval(() => {
    void syncRenderActivity();
    hoverTick();
    void checkMonitorTopology().catch(() => {});
  }, 1_000);
  // 无边框窗口偶发标题栏/边框回归（WM_NCCALCSIZE 竞态，走动等频繁 reposition
  // 时更易触发）：走动/拖拽/跟随/抛掷期 300ms 快速自愈；静止期降到 ~5s 一拍
  // （每次都是一次 IPC + Win32 调用，空闲路径不值得全速跑）
  let frameHealTick = 0;
  frameHealTimer = window.setInterval(() => {
    frameHealTick++;
    const repositioning =
      machine.state === 'walk' || pointer.dragging || fling.active || followEnabled;
    if (!repositioning && frameHealTick % 16 !== 0) return;
    void invoke('ensure_undecorated').catch(() => {});
  }, 300);
  sleepCheckTimer = window.setInterval(checkSleep, 2_000);
  // 提醒卡片跟随：桌宠走动/换姿时头顶卡片贴着可见盒上沿
  remindPosTimer = window.setInterval(() => {
    if (remindCurrent.value && !document.hidden) updateRemindCardPos();
  }, 500);
  // 服装自愈：右键菜单换装走 pet-changed 事件即时应用；这里兜底轮询，
  // 事件偶发丢失/竞态时自动补上（查的是轻量命令，不整份拉设置）。
  // 每拍都是一次设置文件读取，8s 兜底足够（正常路径是事件驱动，轮询只是保险）
  outfitSyncTimer = window.setInterval(() => {
    if (document.hidden) return;
    void invoke<number>('get_pet_outfit', { id: petId })
      .then((idx) => {
        if (Number.isFinite(idx) && idx !== outfitIndex) {
          outfitIndex = idx;
          stage.setOutfit(outfitIndex);
        }
      })
      .catch(() => {});
  }, 8_000);
  await syncRenderActivity();
  if (mountedAborted()) return;

  unlisteners.push(
    await listen<PetInfo>('pet-changed', (e) => {
      const p = e.payload;
      if (p.id !== petId) return;
      currentPetInfo = p;
      lockPosition = p.lockPosition;
      roamEnabled = p.roamEnabled;
      soundEnabled = p.soundEnabled;
      bubbleEnabled = p.bubbleEnabled;
      chatEnabled = p.chatEnabled;
      ambientEnabled = p.ambientEnabled;
      flingEnabled = p.flingEnabled;
      gazeEnabled = p.gazeEnabled;
      stage.gazeEnabled = gazeEnabled;
      typingEnabled = p.typingEnabled;
      musicEnabled = p.musicEnabled;
      beatAction = p.beatAction;
      beatStyle = p.beatStyle;
      applyMusicListener();
      followEnabled = p.followEnabled;
      const outfitWas = outfitIndex;
      outfitIndex = p.outfitIndex ?? 0;
      if (outfitIndex !== outfitWas) stage.setOutfit(outfitIndex);
      const groundWas = groundEnabled;
      groundEnabled = p.groundEnabled;
      if (groundEnabled && !groundWas) {
        // 刚打开：先停掉在飞的抛掷和散步再贴地，否则 settle 会被
        // fling/wander 按它们缓存的旧轨迹逐帧覆盖（互相抢位置）
        stopFling();
        wander?.interrupt();
        void settleGround();
      }
      walkSpeedCss = p.walkSpeed;
      if (p.lockPosition) {
        const wasFlying = fling.active;
        stopFling();
        // 锁定打断抛掷：任务栏模式直接落地，不留悬空
        if (wasFlying && groundEnabled) void settleGround();
      }
      applySoundVolume();
      scheduleAmbient();
      wander?.setLocked(p.lockPosition);
      updateWanderEnabled();
      wander?.setConfig({ freq: p.walkFreq, speed: p.walkSpeed });
      follow?.setEnabled(p.followEnabled);
      void syncFollowMotion();
      void (async () => {
        if (p.petpack && p.petpack !== stage.currentPackId) await reloadPack(p.petpack);
        // 缩放真的变了才重设窗口：每次 pet-changed（改任何开关都会发）都 setSize 是白跑一趟 IPC
        if (typeof p.scale === 'number' && p.scale !== scaleSetting) {
          // 缩放改变窗口尺寸：停掉散步，旧边界/旧 y 已失效，避免和落地抢位
          wander?.interrupt();
          await applyScale(p.scale);
          // 窗口高度变了，任务栏模式的地面线跟着变
          if (groundEnabled) void settleGround();
        }
      })();
    }),
    await listen<{
      volume: number;
      sfxEnabled: boolean;
      bubbleMs: number;
      alwaysOnTop: boolean;
      gravity: number;
      bounceRestitution: number;
      flingMinSpeed: number;
      ambientIntervalSec: number;
      reactSense: number;
      asrEngine?: string;
    }>('global-prefs-changed', (e) => {
      if (e.payload.asrEngine) asrEngine = e.payload.asrEngine === 'local' ? 'local' : 'cloud';
      volume = Math.min(1, Math.max(0, e.payload.volume));
      bubbleMs = Math.min(10_000, Math.max(500, e.payload.bubbleMs));
      gravity = e.payload.gravity;
      bounceRestitution = e.payload.bounceRestitution;
      flingMinSpeed = e.payload.flingMinSpeed;
      ambientIntervalSec = e.payload.ambientIntervalSec;
      reactSense = e.payload.reactSense;
      sfx.setEnabled(e.payload.sfxEnabled);
      sfx.setVolume(volume);
      applyMusicListener();
      applySoundVolume();
      // 闲聊间隔变了：重新排下一次闲聊
      scheduleAmbient();
      void win.setAlwaysOnTop(e.payload.alwaysOnTop).catch(() => {});
    }),
    await listen<{ id: string }>('petpack-changed', (e) => {
      // 编辑器保存了当前皮肤：重载并按新的自然尺寸重设窗口（reloadPack 内处理）
      if (e.payload.id === stage.currentPackId) void reloadPack(e.payload.id);
    }),
    await listen<{ id: string; x: number; y: number }>('pet-moved', (e) => {
      if (e.payload.id !== petId) return;
      wander?.interrupt();
      stopFling(); // 重置位置等外部移动优先于滑行
      follow?.invalidateFrame();
      // 重置位置是明确落点：给跟随同样的冷却，否则一秒内又被拽回光标旁
      followCooldownUntil = performance.now() + FOLLOW_FLING_COOLDOWN_MS;
      hideBubble(); // 桌宠瞬移了，固定位置的气泡会留在原地
      void win
        .setPosition(new PhysicalPosition(e.payload.x, e.payload.y))
        .catch(() => {});
      if (groundEnabled) void settleGround(); // 重置位置后同样贴地
    }),
    await listen<string>('pet-hidden', (e) => {
      if (e.payload === petId) {
        stopFling();
        cancelVoiceHold(); // 隐藏时长按录音作废
        hideBubble();
        // hide() 是异步的：落盘后广播，设置页的在线绿点不再靠 5s 轮询兜底
        void win.hide().finally(() => {
          // 隐藏立即停音乐监听（不等下一拍活动轮询）：麦克风/环回解码不后台跑
          renderVisible = false;
          applyMusicListener();
          // Rust 侧同样按可见性收尾：这是最后一只可见桌宠时停掉环回采集
          void invoke('music_loop_sync').catch(() => {});
          void emit('pet-visibility-changed');
        });
      }
    }),
    // ---------- AI 聊天事件：与聊天窗/设置页共用 chatStream 的过滤规则（唯一订阅入口） ----------
    ...await subscribeChatStream(
      {
        petId: () => petId,
        sessionId: () => chatSessionId,
        runId: () => chatRunId,
        // 语音直发后等待受理的窗口内：发送前校验失败的回执要送回这里提示
        awaitingStart: () => voiceSentAt > 0,
      },
      {
        start: (p) => {
          chatRunId = p.runId;
          chatSessionId = p.sessionId;
          voiceSentAt = 0; // 已被接收，之后若再出错是流内错误，走正常分支
          // 旧回答的句子可能还在展示期里等：打断它，别让它到点后收掉新一轮的思考气泡
          interruptChatPlayback();
          // 语音直发的会话与对话钮/聊天窗共用（接力）
          localStorage.setItem(`petinput-session-${petId}`, String(p.sessionId));
          chatActive = true;
          chatSpeakStarted = false;
          chatSentenceBuf = '';
          // 用户发消息 = 打断闲聊/反馈：清掉显示中的气泡、停掉在播的动作语音，
          // 气泡位让给即将到来的聊天回答
          hideBubble();
          clearChatBubbleQueue();
          voiceBus.stopAll();
          // 唤醒 + 静止让位：思考中不走动不跟随（散步闸门查 chatActive）
          sleeping = false;
          stage.sleeping = false;
          stage.noteActivity(true);
          wander?.interrupt();
          stage.play('thinking');
          // 发送即时反馈：思考中气泡（三点动画），首句到达后自动被回答替换
          if (bubbleEnabled) void showBubble('', undefined, true);
          sfx.play('think');
        },
        delta: (_sessionId, delta) => {
          if (!chatActive) return;
          feedChatDelta(delta);
        },
        // 工具轮：模型在调工具（delta 会停一段），刷新思考气泡避免死寂；
        // 30s 安全兜底靠 showBubble 的 thinking 计时，这里重挂等于续期
        toolStart: () => {
          if (!chatActive) return;
          // 已有句子在播就别用思考点顶掉它（「我先查一下…」这类话刚显示就消失很突兀）
          if (bubbleEnabled && !chatBubblePlaying) void showBubble('', undefined, true);
        },
        tool: () => {},
        done: (p) => {
          // 尾句（流结束时还没遇到句读的剩余文本）
          const tail = chatSentenceBuf.trim();
          // 取消/无文字回答（纯工具轮）：思考气泡收起、队列作废，不再有内容来替换它
          if (p.cancelled || !p.content) {
            interruptChatPlayback(); // 展示位由这里决定（收起），旧播放器醒来不要再动气泡
            hideBubble();
            clearChatBubbleQueue();
          } else if (tail && bubbleEnabled) {
            // 尾句入队：流式结束但队列里可能还有没播完的句子，按阅读节奏继续
            enqueueChatSentence(tail);
          }
          chatEnd();
          // TTS 朗读（可选）：纯文本（剥 markdown 记号再念，代码块跳过）
          if (!p.cancelled) {
            void speakTts(stripMarkdownForSpeech(p.content));
          }
        },
        error: (p) => {
          // runId 为空 = 发送前校验失败（busy/no-api-key）：聊天窗已提示，不能打断当前回复。
          // 但语音发送时聊天窗未必开着——刚用语音说过话就补一句短提示
          // （正在回复中除外：busy 的时候气泡位正被回答占着，硬插会把它顶掉）
          if (p.runId === null || p.runId !== chatRunId) {
            if (
              p.runId === null &&
              voiceSentAt > 0 &&
              performance.now() - voiceSentAt < 8000 &&
              bubbleEnabled &&
              !chatActive
            ) {
              voiceSentAt = 0;
              void showBubble(voiceSendErrorText(p.code), 4000);
            }
            return;
          }
          interruptChatPlayback(); // 展示位交给下面的错误提示，别被旧句子的展示期到点收走
          chatEnd();
          clearChatBubbleQueue();
          stage.play('failed');
          if (bubbleEnabled) void showBubble(chatFailedText(p.code));
        },
      },
    ),
    // ---------- Agent 协作（阶段 4）：入站通知 + 出站任务播报 ----------
    await listen<{ petId: string; status: string; text: string }>('agent-notify', (e) => {
      if (e.payload.petId !== petId) return;
      const { status, text } = e.payload;
      // 唤醒 + 停下当前走动，播对应语义动作（info 不播动作只冒泡）
      sleeping = false;
      stage.sleeping = false;
      stage.noteActivity(true);
      wander?.interrupt();
      if (status === 'done') stage.play('done');
      else if (status === 'failed') stage.play('failed');
      if (status === 'done') sfx.play('sparkle');
      else if (status === 'failed') sfx.play('sad');
      else sfx.play('pop');
      if (bubbleEnabled && text) void showBubble(text, sentenceBubbleMs(text, bubbleMs));
      if (text) void speakTts(stripMarkdownForSpeech(text));
    }),
    await listen<{ petId: string }>('agent-task-start', (e) => {
      if (e.payload.petId !== petId) return;
      agentThinking = true;
      sleeping = false;
      stage.sleeping = false;
      stage.noteActivity(true);
      wander?.interrupt();
      stage.play('thinking');
      if (bubbleEnabled) void showBubble('', undefined, true); // 任务思考气泡
      sfx.play('think');
    }),
    await listen<{ petId: string; ok: boolean; cancelled: boolean }>('agent-task-done', (e) => {
      if (e.payload.petId !== petId) return;
      agentThinking = false;
      // 思考期间到点的散步正在 0.4–0.9s 短周期重试，闸门一开就会走起来并把结果气泡掐断：
      // 重新排一次散步，让「任务完成了！」能显示完
      wander?.interrupt();
      if (e.payload.cancelled) {
        hideBubble(); // 取消：思考气泡收起
        return;
      }
      if (e.payload.ok) {
        stage.play('done');
        if (bubbleEnabled) void showBubble('任务完成了！');
        sfx.play('sparkle');
      } else {
        stage.play('failed');
        if (bubbleEnabled) void showBubble('任务好像出问题了…');
        sfx.play('sad');
      }
    }),
    // 其他桌宠的聊天气泡占用：它的回答在气泡里时，本宠的台词/闲聊让位
    await listen<{ petId: string; until: number }>('chat-bubble-hold', (e) => {
      if (e.payload.petId === petId) return;
      foreignBubbleUntil = e.payload.until;
    }),
    // 音乐节拍环回死亡（Rust 侧已按退避重连失败）：本宠还开着且可见就回退麦克风（隐藏时不得偷开麦）
    await listen<{ running: boolean }>('music-loop-status', (e) => {
      if (!e.payload.running && musicEnabled && renderVisible && !document.hidden && musicListener?.isLoopback) {
        musicListener.stop();
        void musicListener.start();
        // 用户选的是「听系统在放什么」，突然改用麦克风（还可能弹授权框）不能悄无声息
        if (bubbleEnabled && !chatActive && !voiceHold && !remindCurrent.value) {
          void showBubble('（没抓到系统声音，先改用麦克风听节奏）', 4500);
        }
      }
    }),
    // 提醒触发（Rust 15s 调度；target 定向到本宠或 all）
    await listen<RemindActive>('pet-remind', (e) => {
      if (document.hidden) {
        remindQueue.push(e.payload);
        return;
      }
      remindQueue.push(e.payload);
      pumpRemind();
    }),
    // 打字反应（Rust 全局键盘监听节流广播；本宠开了才动）
    await listen('pet-typing', () => {
      if (!typingEnabled || document.hidden || sleeping || machine.state === 'walk') return;
      const now = performance.now();
      if (now - lastTypingNudge < 55) return;
      lastTypingNudge = now;
      stage.nudge(1);
    }),
    // 人设预设变更：闲聊 persona 解析输入
    await listen<AiPreset[]>('ai-presets-changed', (e) => {
      aiPresets.value = e.payload;
    }),
    await listen<{ ttsEnabled: boolean; llmAmbient: boolean; enabled: boolean; apiKeySet: boolean }>(
      'llm-prefs-changed',
      (e) => {
        ttsEnabled = e.payload.ttsEnabled;
        llmAmbient = e.payload.llmAmbient;
        llmEnabled = e.payload.enabled;
        apiKeySet = e.payload.apiKeySet;
      },
    ),
    // 本地语音模型的下载/删除：决定长按说话走本地还是回退云端
    await listen<{ installed: boolean }>('asr-local-changed', (e) => {
      localModelInstalled = !!e.payload.installed;
    }),
    // 全局快捷键 Alt+Q：按住说话，松开发送（Rust 定向到本宠）
    await listen<{ phase: string }>('voice-hotkey', (e) => {
      if (e.payload.phase === 'start') void startVoiceHold();
      else void finishVoiceHold();
    }),
    // ---------- LLM 工具调用（聊天里模型主动控制桌宠身体） ----------
    await listen<{ petId: string; name: string; action?: string }>('pet-tool', (e) => {
      if (e.payload.petId !== petId) return;
      // set_outfit 由 Rust 写设置 + pet-changed 广播，既有换装链路自动应用；
      // 这里只处理 play_motion（模型要求的动作，带声播放）
      if (e.payload.name !== 'play_motion' || !e.payload.action) return;
      const allowed = ['click', 'pat', 'done', 'failed', 'thinking', 'speaking', 'sleep', 'hover'] as const;
      const action = allowed.find((a) => a === e.payload.action);
      if (!action) return;
      sleeping = false;
      stage.sleeping = false;
      stage.noteActivity(true);
      stage.play(action, { sound: true });
    }),
  );
  // 注册这批监听本身也是长异步：期间卸载则补清（onUnmounted 跑在 push 入数组之前）
  if (mountedAborted()) return;
});

onUnmounted(() => {
  destroyed = true;
  // 不得换掉数组对象：push(await listen…) 的数组引用在 await 前已捕获，
  // 重新赋值会让卸载后才完成的 push 落进孤儿数组、监听泄漏（迟到的由 mountedAborted 补清）
  unlisteners.forEach((u) => u());
  document.removeEventListener('visibilitychange', syncRenderActivity);
  if (activityTimer !== null) window.clearInterval(activityTimer);
  if (frameHealTimer !== null) window.clearInterval(frameHealTimer);
  if (sleepCheckTimer !== null) window.clearInterval(sleepCheckTimer);
  if (outfitSyncTimer !== null) window.clearInterval(outfitSyncTimer);
  stopSnore();
  if (remindPosTimer !== null) window.clearInterval(remindPosTimer);
  if (ambientTimer !== null) window.clearTimeout(ambientTimer);
  disarmLongPress();
  cancelVoiceHold(); // 长按录音在途/已建立：清麦克风、ScriptProcessor、partial 轮询与会话
  stopFling();
  ttsCleanups.forEach((c) => c()); // 每条在途 TTS 独立收尾：停 rAF、断开频谱节点、口型归零
  voiceBus.stopAll(); // 停掉可能还在播的 TTS
  void audioCtx?.close().catch(() => {});
  audioCtx = null;
  follow?.stop();
  wander?.stop();
  musicListener?.stop();
  musicListener = null;
  pointer.stop();
  stage.destroy();
  hideBubble();
});

function onDown(e: PointerEvent): void {
  if (e.button !== 0 || !stage.hitTest(e.offsetX, e.offsetY)) return;
  void invoke('note_pet_active', { id: petId }).catch(() => {});
  sfx.unlock(); // 用户手势：解锁自动播放限制（此后音效才可出声）
  musicListener?.resume(); // 音乐节拍的 AudioContext 同步补恢复（自动启动时无手势会被挂起）
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  pressed = true;
  moved = false;
  downX = e.clientX;
  downY = e.clientY;
  // 用户主动交互：解除抛掷后的跟随冷却
  followCooldownUntil = 0;
  // 滑行中再按：立即抓住
  if (fling.active) {
    stopFling();
    void saveWindowState();
  }
  // 休眠中交互：立即唤醒（不补播 idle，让随后的反应动作直接接管）
  if (sleeping) {
    sleeping = false;
    stage.sleeping = false;
  }
  stage.headPartsPress();
  stage.nudge(0.9); // 按压弹簧回弹：点击反馈 Q 弹感（与短促表情帧配合）
  // 提醒确认优先于普通点击反应：点桌宠 = 「知道了」（排队中的下一条稍后自动弹）
  if (remindCurrent.value) {
    stage.noteActivity(true);
    confirmRemind();
    // 只按不拖：暂停命中轮询（按压中移出轮廓不切穿透、不丢 pointerup），
    // 并清空速度样本——否则松手读到上一次拖拽的旧速度会把桌宠抛飞
    pointer.beginDrag(false);
    return;
  }
  machine.set('click');
  // 快速二次按下 = 双击：弹出输入条（主对话入口）+ 摸头（pat 绑定可缺省）
  const isDouble = performance.now() - lastTapAt < DOUBLE_TAP_MS;
  if (isDouble && chatEnabled) void openPetInput();
  if (isDouble && hasPatBinding()) {
    clickFb = stage.play('pat', { sound: true }) ?? null;
  } else {
    // 命中区域差异化反应：命中的 HitArea 配置了 hitReactions → 播对应绑定，否则回退 click
    clickFb = (reactionFor(e.offsetX, e.offsetY) ?? stage.play('click', { sound: true })) ?? null;
  }
  if (clickFb?.sound) announceVoice(true);
  stage.noteActivity(true);
  // 按住期间统一暂停命中轮询；锁定位置时只按不拖（follow=false 不移动窗口）
  pointer.beginDrag(!lockPosition);
  armLongPress();
}

/** pet 里有没有可用的 pat（摸头）绑定：sprite 看帧序列，live2d 看动作组 */
function hasPatBinding(): boolean {
  const m = stage.packContext?.manifest;
  const b = m?.animations.pat;
  if (!m || !b) return false;
  return m.engine === 'sprite' ? !!b.frames?.length : !!b.motion;
}

/** 命中区域反应：命中的 HitArea 名在 hitReactions 里有配置 → 播对应绑定 */
function reactionFor(x: number, y: number): MotionFeedback | undefined {
  const reactions = stage.packContext?.manifest.hitReactions;
  if (!reactions) return undefined;
  for (const name of stage.hitAreasAt(x, y)) {
    const binding = reactions[name];
    if (binding?.motion) return stage.playBinding(binding, undefined, { sound: true }) ?? undefined;
  }
  return undefined;
}

/** 原地按住 LONG_PRESS_MS（没拖动、没松手）→ 按住说话。
 *  不依赖皮肤的 pat 绑定：那是双击摸头用的，和长按说话无关（旧「长按摸头」留下的守卫曾让没配 pat 的皮肤长按没反应） */
function armLongPress(): void {
  disarmLongPress();
  longPressTimer = window.setTimeout(() => {
    longPressTimer = null;
    if (!pressed || moved) return;
    void startVoiceHold();
  }, LONG_PRESS_MS);
}

function disarmLongPress(): void {
  if (longPressTimer !== null) {
    window.clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

/**
 * 松手/点放收尾：一次取齐窗口状态，立刻决定抛掷或贴地。
 * 台词不在此刻显示——抛掷时记到 pendingQuote（首次触地弹跳时显示，未触地则
 * 停在终点后显示），不抛则等贴地完成后就地显示，避免台词落在桌宠已经离开的松手点。
 */
async function afterDragRelease(quote: MotionFeedback | null): Promise<void> {
  try {
    const [monitor, size, pos, sf] = await Promise.all([
      currentMonitor(),
      win.outerSize(),
      win.outerPosition(),
      win.scaleFactor(),
    ]);
    if (!monitor) {
      showFeedbackBubble(quote);
      return;
    }
    const { vx, vy } = pointer.velocity();
    if (flingEnabled && !lockPosition && !fling.active && Math.hypot(vx, vy) >= flingMinSpeed) {
      wander?.interrupt();
      // 抛掷会带着窗口飞：先收起气泡，台词等滑行停在最终位置再显示；
      // 飞行期间抑制穿透切换（状态高频翻转 + 每次切换都闪）
      hideBubble();
      stage.suppressHitToggle = true;
      pendingQuote = quote;
      const area = monitor.workArea;
      // 任务栏模式：下边界延长到地面线（脚底踩线），抛体受重力落在线上弹跳，
      // 停下时就在地面——不再有"滑行停下后再吸附一下"的二段跳变
      const maxY = groundEnabled
        ? groundLineY(area.position.y, area.size.height, size.height, sf)
        : area.position.y + area.size.height - size.height;
      fling.start(
        { x: pos.x, y: pos.y },
        { vx, vy },
        {
          x: area.position.x,
          y: area.position.y,
          width: area.size.width,
          height: maxY + size.height - area.position.y,
        },
        { w: size.width, h: size.height },
        // 重力仅任务栏模式生效；弹性两种模式共用（撞墙/落地一致）
        groundEnabled
          ? { gravity, restitution: bounceRestitution }
          : { restitution: bounceRestitution },
      );
      return;
    }
    // 锁定位置时贴地路径也跳过：锁定语义下点放不许挪动桌宠，只显示台词
    if (groundEnabled && !lockPosition) {
      await applyGround(monitor.workArea, size.height, pos, sf);
      await saveWindowState();
    }
    // 没抛出去且已贴地（或本来就在地面）：停在最终位置再显示台词
    showFeedbackBubble(quote);
  } catch {
    // 窗口状态暂时拿不到就放弃本次收尾
  } finally {
    releaseBusy = false;
  }
}

async function onContextMenu(e: MouseEvent): Promise<void> {
  e.preventDefault();
  void invoke('note_pet_active', { id: petId }).catch(() => {});
  // 菜单窗口锚在光标处：把窗口内坐标换算成屏幕物理坐标传给 Rust
  try {
    const [sf, pos] = await Promise.all([win.scaleFactor(), win.outerPosition()]);
    await invoke('show_pet_menu', {
      id: petId,
      x: pos.x + Math.round(e.clientX * sf),
      y: pos.y + Math.round(e.clientY * sf),
    });
  } catch {
    // 菜单窗口不可用（旧后端/浏览器调试）就静默放弃
  }
}

function onMove(e: PointerEvent): void {
  if (!pressed || lockPosition) return;
  if (!moved && Math.hypot(e.clientX - downX, e.clientY - downY) > 6) {
    moved = true;
    disarmLongPress();
    cancelVoiceHold(); // 长按说话被拖拽打断：作废录音
    machine.set('drag');
    dragFb = stage.play('drag', { sound: true }) ?? null;
    if (dragFb?.sound) announceVoice(true);
    hideBubble();
  }
}

function onUp(): void {
  if (!pressed) return;
  pressed = false;
  // 长按说话中松手：结束录音→识别→发送（不走点击反馈；无窗口收尾，
  // 不立 release 闸门——立了没人降，follow 会被 !releaseBusy 永久卡死）
  if (voiceHold) {
    disarmLongPress();
    pointer.endDrag();
    stage.noteActivity(true);
    machine.set('idle');
    void finishVoiceHold();
    return;
  }
  // 录音还在启动（等麦克风/识别会话）时松手：作废这一次。不处理的话录音会在松手之后才建立，
  // 然后一直开着没人结束，下次点击松手就把这段环境音送去转写
  if (voiceHoldStarting) {
    disarmLongPress();
    pointer.endDrag();
    stage.noteActivity(true);
    machine.set('idle');
    cancelVoiceHold();
    return;
  }
  // 收尾闸门立起：抛掷/落地取状态期间跟随让位（见 afterDragRelease 的 finally）
  releaseBusy = true;
  const wasTap = !moved;
  disarmLongPress();
  pointer.endDrag();
  machine.set('idle');
  stage.noteActivity(true);
  if (wasTap) {
    playFeedbackSound(clickFb);
    lastTapAt = performance.now();
    const quote = clickFb;
    clickFb = null;
    // 点放/微动（不足 moved 阈值的几像素）也算一次收尾；可能落地 → 台词停稳再显示
    void afterDragRelease(quote);
  } else {
    // 拖拽结束：音效立即出，台词（如"别拽我啦"）等停在最终位置再弹
    playFeedbackSound(dragFb);
    const quote = dragFb;
    dragFb = null;
    follow?.invalidateFrame(); // 拖拽挪了窗口，跟随需要重新定位
    void afterDragRelease(quote);
  }
  void saveWindowState();
}
</script>

<template>
  <div class="root">
    <div
      ref="el"
      class="stage"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
      @lostpointercapture="onUp"
      @contextmenu="onContextMenu"
    />
    <div v-if="error" class="badge">{{ error }}</div>
    <!-- 提醒卡片：头顶常驻（不可点，确认 = 点桌宠本体），走动跟随 -->
    <div
      v-if="remindCurrent"
      class="remind-card"
      :style="{ left: remindCardPos.left + 'px', top: remindCardPos.top + 'px' }"
    >
      <span class="rc-icon" v-html="remindIcon"></span>
      <div class="rc-main">
        <b>{{ remindTitle }}</b>
        <span v-if="remindMemo" class="rc-memo">{{ remindMemo }}</span>
        <span class="rc-hint">点击桌宠确认</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.root {
  position: relative;
  width: 100vw;
  height: 100vh;
  user-select: none;
}

.stage {
  position: absolute;
  inset: 0;
  touch-action: none;
}

.badge {
  position: absolute;
  top: 4px;
  left: 6px;
  max-width: 90%;
  font: 12px/1.4 'Segoe UI', 'Microsoft YaHei', sans-serif;
  color: #ffb4b4;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
  pointer-events: none;
}

/* 提醒卡片（头顶，浅色小卡与设置主题同族；token 见 src/ui/theme.css） */
.remind-card {
  position: absolute;
  transform: translate(-50%, -100%);
  display: flex;
  gap: 9px;
  align-items: center;
  max-width: 240px;
  padding: 9px 13px;
  background: var(--card-float);
  border: 1px solid var(--border);
  border-radius: 13px;
  box-shadow: 0 5px 16px var(--accent-shadow);
  pointer-events: none;
  z-index: 10;
  font: 12px/1.45 var(--font-ui);
  color: var(--text);
}
.remind-card .rc-icon {
  flex: none;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  color: var(--accent);
  background: var(--accent-tint);
  border-radius: 8px;
}
.remind-card .rc-icon :deep(svg) {
  width: 17px;
  height: 17px;
}
.remind-card .rc-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.remind-card .rc-main b {
  font-size: 12.5px;
  color: var(--text);
}
.remind-card .rc-memo {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 170px;
}
.remind-card .rc-hint {
  font-size: 10.5px;
  color: var(--text-3);
}
</style>
