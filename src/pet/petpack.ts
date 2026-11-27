import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { SemanticAction, WalkFreq } from './types';
import { normReminders, type RemindKind, type RemindLinePool, type Reminders } from './reminders.ts';

/** 语音识别引擎：cloud（OpenAI 兼容 API）| local（SenseVoice 离线） */
export type AsrEngine = 'cloud' | 'local';
/** 界面主题：system（跟随系统 prefers-color-scheme）| light | dark */
export type UiTheme = 'system' | 'light' | 'dark';

export type PetEngineKind = 'live2d' | 'sprite';

/** 语义动作在 petpack 里的绑定（live2d 用 motion + 可选 index/expression，sprite 用 frames） */
export interface PetpackAnimation {
  motion?: string;
  /** Live2D：指定动作条目索引（0 起）；缺省在组内随机（不连续重复） */
  index?: number;
  expression?: string;
  frames?: number[];
  fps?: number;
  loop?: boolean;
  /**
   * 组内按条目索引加权（默认 1）：让"常做的动作"更常出现。
   * 仅对组内随机（未指定 index）生效，主要供 idle 轮换使用；键是索引字符串。
   */
  weights?: Record<string, number>;
  /** 单次播放结束后回到的语义动作（默认 idle） */
  back?: SemanticAction;
}

export interface SpritePart {
  sheet: string;
  frameW: number;
  frameH: number;
  cols: number;
  /** 部件帧左上角在主帧坐标系里的位置（与主帧同像素密度） */
  offsetX: number;
  offsetY: number;
  /** 分层动效角色：head = 呼吸/视线跟随只动这层（身体不动） */
  role?: 'head';
}

export interface SpriteMeta {
  sheet: string;
  frameW: number;
  frameH: number;
  cols: number;
  /** 可选分层：各部件复用主表的动作帧序列（帧号一一对应） */
  parts?: SpritePart[];
}

/**
 * 换装选项：一组模型参数注入（Live2D 服装开关参数，如 ATRI 的 Param9/10/17/18/36）。
 * 引擎在每帧渲染前把参数写回核心模型，覆盖任何动作残留；index 0（默认装）不注入。
 */
export interface PetpackOutfit {
  name: string;
  /** 参数 Id → 值（如 { "Param10": 30 }） */
  params?: Record<string, number>;
  /** 备选：用模型自带表情切换（与悬停等表情绑定互斥，慎用） */
  expression?: string;
}

/**
 * 头顶部件（蹲在桌宠头上的小摆件，参考 BUG Clicker headTop 槽位）：
 * 独立程序化动画（空闲跳/点击压扁+闭眼/影子），与渲染引擎无关。
 * 挂点 anchor 为部件内容底边中心落在**主帧布局区**（裁剪框拟合后的稳定区域，
 * 不含头顶部件自身等覆盖层）的比例位置。
 */
export interface PetpackHeadPart {
  image: string;
  blinkImage?: string;
  anchor?: { fx: number; fy: number };
  /** 内容宽度 = 布局区宽 × size（默认 0.25） */
  size?: number;
  /** 空闲跳跃间隔 ms（0 = 不跳，默认 1600） */
  hopEvery?: number;
  /** 跳跃高度 px（默认 14） */
  hopHeight?: number;
  /** 点击压扁（默认 true；带 blinkImage 时按压同时闭眼） */
  press?: boolean;
  shadow?: { alpha?: number; dy?: number };
}

/**
 * 作者权利声明（分享生态）：可否直播/修改/二次分发/署名要求 + 警告标签。
 * 转换器从 cvclk author 带入；PackCard 详情展示。
 */
export interface PetpackRights {
  link?: string;
  memo?: string;
  /** 允许直播 / 修改 / 二次分发 / 需要署名 */
  stream?: boolean;
  edit?: boolean;
  redistribute?: boolean;
  credit?: boolean;
  /** 警告标签（blood/violence/horror/nudity/bugs/flash 等） */
  warn?: string[];
  /** 警告自由补充 */
  warnEtc?: string;
}

export interface PetpackManifest {
  id: string;
  name: string;
  version?: string;
  author?: string;
  /** 作者权利声明（见 PetpackRights） */
  rights?: PetpackRights;
  engine: PetEngineKind;
  /** live2d: 模型入口文件（相对皮肤包根） */
  entry?: string;
  /** sprite: 精灵图元数据 */
  sprite?: SpriteMeta;
  /**
   * 整体显示缩放系数（默认 1 = 画布适配 360×480 参考框）：画布内容偏大/留白多的
   * 皮肤用 <1 的值整体调小（如内置上香熊猫 0.65），所有缩放设置档位同比变小。
   */
  displayScale?: number;
  animations: Partial<Record<SemanticAction, PetpackAnimation>>;
  /**
   * Live2D 命中区域差异化反应：HitArea 区域名 → 动作绑定。
   * 点击命中配置过的区域时播对应绑定，未配置的区域回退 click 绑定（sprite 引擎无此概念）。
   */
  hitReactions?: Record<string, PetpackAnimation>;
  /**
   * 时段问候：待机闲聊按系统时段优先取对应条目（无配置的时段走 idle 绑定，行为不变）。
   * 划分见 timeSlot()：morning 5–10 / afternoon 11–16 / evening 17–22 / night 23–4。
   */
  timeGreetings?: Partial<Record<TimeSlot, PetpackAnimation>>;
  /**
   * 换装名单（Live2D）：UI 展示顺序 = [默认, outfits[0], outfits[1]…]，
   * Pet.outfitIndex 0 = 默认装，i = outfits[i-1]。
   */
  outfits?: PetpackOutfit[];
  /** 交互反馈素材：点击随机音效 / 点击随机气泡文本 */
  interactions?: {
    clickSounds?: string[];
    clickTexts?: string[];
    /** Live2D 动作自带台词时优先显示模型台词（与语音同条对应），默认 true */
    motionText?: boolean;
  };
  /** 提醒场景台词：kind → 出现时(before)/确认后(after) 台词池 */
  remindLines?: Partial<Record<RemindKind, RemindLinePool>>;
  /** 头顶部件（蹲在头上的小摆件：跳一跳/按压眨眼/点击压扁/影子） */
  headParts?: PetpackHeadPart[];
  /**
   * 呼吸感（sprite 皮肤）：整体缓慢上下微动；存在 role:'head' 部件层时
   * 呼吸自动转移到头层（身体不动）。Live2D 待机动作自带呼吸，无需配置。
   */
  breathe?: { amp?: number; periodMs?: number };
  /** 气泡样式（随皮肤定制；缺省浅色） */
  bubble?: {
    theme?: 'light' | 'dark';
    /** 强调色（边框/尾巴，CSS 颜色字符串） */
    accent?: string;
  };
  /** 人设（阶段 3 LLM 聊天使用） */
  persona?: { prompt?: string; voice?: string };
}

/** 皮肤列表条目：内置包走前端静态资源，用户包走 asset 协议 */
export interface PackEntry {
  id: string;
  name: string;
  engine: PetEngineKind;
  source: 'builtin' | 'user';
  /** 以 / 结尾的基础 URL */
  baseUrl: string;
  /** 用户包的文件系统目录（内置包无）；用于"编辑配置" */
  dirPath?: string;
  /** 导入时自动生成的配置（可编辑精调） */
  generated?: boolean;
  /** 导入时间（epoch ms；内置包无） */
  importedAt?: number | null;
}

interface UserPackInfo {
  id: string;
  name: string;
  engine: string;
  path: string;
  generated: boolean;
  importedAt?: number | null;
}

/** 皮肤列表排序方式 */
export type PackSort = 'name' | 'engine' | 'recent';

/**
 * 纯函数：皮肤列表按关键字过滤 + 排序（便于单测）。
 * query 匹配名称或 id（大小写不敏感）；空串不过滤。
 */
export function filterSortPacks(packs: PackEntry[], query: string, sort: PackSort): PackEntry[] {
  const kw = query.trim().toLowerCase();
  const hit = packs.filter(
    (p) => !kw || p.name.toLowerCase().includes(kw) || p.id.toLowerCase().includes(kw),
  );
  const byName = (a: PackEntry, b: PackEntry) => a.name.localeCompare(b.name, 'zh-Hans-CN');
  const arr = [...hit];
  if (sort === 'engine') {
    arr.sort((a, b) => a.engine.localeCompare(b.engine) || byName(a, b));
  } else if (sort === 'recent') {
    // 无导入时间（内置包）排最后
    arr.sort((a, b) => (b.importedAt ?? 0) - (a.importedAt ?? 0) || byName(a, b));
  } else {
    arr.sort(byName);
  }
  return arr;
}

/** 时段问候的时段划分（timeSlot 按小时归类） */
export type TimeSlot = 'morning' | 'afternoon' | 'evening' | 'night';

export const TIME_SLOTS: TimeSlot[] = ['morning', 'afternoon', 'evening', 'night'];

/** 纯函数：小时 → 时段（morning 5–10 / afternoon 11–16 / evening 17–22 / night 23–4） */
export function timeSlot(hour: number): TimeSlot {
  if (hour >= 5 && hour <= 10) return 'morning';
  if (hour >= 11 && hour <= 16) return 'afternoon';
  if (hour >= 17 && hour <= 22) return 'evening';
  return 'night';
}

/** 单只桌宠实例（与 Rust petpack::Pet 对应） */
export interface PetInfo {
  id: string;
  /** null = 使用皮肤列表第一项 */
  petpack: string | null;
  /** 自定义显示名；null 时回退「皮肤名 · 序号」 */
  displayName: string | null;
  x: number | null;
  y: number | null;
  scale: number | null;
  lockPosition: boolean;
  roamEnabled: boolean;
  soundEnabled: boolean;
  bubbleEnabled: boolean;
  /** 待机闲聊：空闲时每隔一阵随机播一条动作+语音+气泡 */
  ambientEnabled: boolean;
  /** 拖拽抛掷：松手带惯性滑行、撞屏幕边缘反弹 */
  flingEnabled: boolean;
  /** 视角跟随：眼神看向鼠标方向，静止后慢慢回正 */
  gazeEnabled: boolean;
  /** 打字反应：全局键盘监听（仅计数），按键时轻点一下 */
  typingEnabled: boolean;
  /** 音乐节拍：听音乐跟着节奏点头（系统环回/麦克风输入） */
  musicEnabled: boolean;
  /** 节拍动作：nod = 只律动；random = 随机；其余 = 皮肤 animations 的键（每 8 拍播一次） */
  beatAction: BeatAction;
  /** 节拍律动部位：auto = 跟随皮肤能力；head = 只动头；body = 只动身体 */
  beatStyle: BeatStyle;
  /** 跟随鼠标：空闲时慢慢走到鼠标位置，光标移动实时改路径 */
  followEnabled: boolean;
  /** 任务栏模式：贴在当前显示器工作区底沿（任务栏上沿）活动 */
  groundEnabled: boolean;
  /** AI 聊天（阶段 3）：关闭时这只桌宠不参与聊天 */
  chatEnabled: boolean;
  /** 显示器锚点：窗口左上角在所在显示器工作区内的归一化位置（热插拔/改分辨率还原用） */
  anchor?: { display: string; fx: number; fy: number } | null;
  /** AI 人设预设 id；null = 使用皮肤包自带 persona */
  personaPreset: string | null;
  /** 当前服装：0 = 模型默认，i = 皮肤包 manifest.outfits[i-1] */
  outfitIndex: number;
  alwaysOnTop: boolean;
  walkFreq: WalkFreq;
  walkSpeed: number;
}

/** 节拍动作键：nod = 只律动；random = 随机；其余为皮肤 animations 里的键 */
export type BeatAction = string;

/** 节拍律动部位：auto = 跟随皮肤能力；head = 只动头；body = 只动身体（避免头身分离） */
export type BeatStyle = 'auto' | 'head' | 'body';

const normBeatAction = (v: unknown): BeatAction =>
  typeof v === 'string' && v.trim() ? v.trim() : 'nod';

const BEAT_STYLES: BeatStyle[] = ['auto', 'head', 'body'];

export const normBeatStyle = (v: unknown): BeatStyle =>
  BEAT_STYLES.includes(v as BeatStyle) ? (v as BeatStyle) : 'auto';

/** Agent 协作（阶段 4）：入站通知网关配置（127.0.0.1 HTTP + MCP，token 鉴权）。
 * token 存系统凭据管理器，get_settings 返回里恒为空，实际值走 agent_notify_token 命令。 */
export interface AgentNotifyPrefs {
  enabled: boolean;
  port: number;
  token: string;
}

/** 出站任务派发的 agent 命令配置；args 中 {prompt} 占位符替换为任务文本 */
export interface AgentProfile {
  id: string;
  name: string;
  command: string;
  args: string[];
}

/** AI 人设预设（用户自定义；桌宠按 personaPreset 引用，语言指令附加到系统提示词） */
export interface AiPreset {
  id: string;
  name: string;
  prompt: string;
  /** auto | zh | en | ja */
  language: string;
}

/** 自定义 LLM 连接配置（保存的地址+模型组合，一键切换；key 全局共用） */
export interface LlmProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
}

/** 全局设置 + 全部桌宠实例 */
export interface QuietMode {
  until: number;
  keepAlarms: boolean;
}

export interface AppSettings {
  pets: PetInfo[];
  /** 点击音效音量 0–1（全局） */
  volume: number;
  /** 动森风互动音效（聊天拟声/语音提示/任务提醒），全局开关 */
  sfxEnabled: boolean;
  /** 气泡停留时长（毫秒，全局） */
  bubbleMs: number;
  /** 抛掷重力（物理 px/s²，任务栏模式落地手感） */
  gravity: number;
  /** 反弹恢复系数 0–0.8：撞墙/落地弹跳强度 */
  bounceRestitution: number;
  /** 触发抛掷的最低松手速度（物理 px/s） */
  flingMinSpeed: number;
  /** 待机闲聊最短间隔（秒，实际在 min–min×4.25 间随机） */
  ambientIntervalSec: number;
  /** 语音识别引擎：cloud（OpenAI 兼容 API）| local（SenseVoice 离线） */
  asrEngine: AsrEngine;
  /** 节拍反应灵敏度 1–10 */
  reactSense: number;
  /** 界面主题（全局）：跟随系统/浅色/深色 */
  uiTheme: UiTheme;
  /** 提醒系统（闹钟/吃药/喝水/待办；调度在 Rust 侧） */
  reminders: Reminders;
  quietMode: QuietMode;
  /** Agent 协作（阶段 4） */
  agentNotify: AgentNotifyPrefs;
  agents: AgentProfile[];
  /** AI 人设预设 */
  aiPresets: AiPreset[];
  /** 自定义 LLM 连接配置 */
  llmProfiles: LlmProfile[];
  /** 所有桌宠窗口共用置顶开关 */
  alwaysOnTop: boolean;
}

const WALK_FREQS: WalkFreq[] = ['quiet', 'normal', 'lively'];

const normWalkFreq = (v: unknown): WalkFreq =>
  WALK_FREQS.includes(v as WalkFreq) ? (v as WalkFreq) : 'normal';

/** Rust 返回的原始设置（字段可能缺失/来自旧版本），normalizeSettings 统一修复 */
export interface RawAppSettings {
  pets?: Array<Partial<Omit<PetInfo, 'walkFreq'>> & { walkFreq?: unknown }>;
  volume?: number;
  sfxEnabled?: boolean;
  bubbleMs?: number;
  gravity?: number;
  bounceRestitution?: number;
  flingMinSpeed?: number;
  ambientIntervalSec?: number;
  agentNotify?: Partial<AgentNotifyPrefs>;
  agents?: unknown;
  aiPresets?: unknown;
  llmProfiles?: unknown;
  asrEngine?: unknown;
  reactSense?: unknown;
  uiTheme?: unknown;
  reminders?: unknown;
  quietMode?: Partial<QuietMode>;
  alwaysOnTop?: boolean;
}

const finiteOr = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

const normAsrEngine = (v: unknown): AsrEngine => (v === 'local' ? 'local' : 'cloud');

const normUiTheme = (v: unknown): UiTheme => (v === 'light' || v === 'dark' ? v : 'system');

/** 人设预设清洗：丢缺 id/prompt 的坏条目，语言收敛到合法值 */
export function normAiPresets(raw: unknown): AiPreset[] {
  if (!Array.isArray(raw)) return [];
  const langs = ['auto', 'zh', 'en', 'ja'];
  const seen = new Set<string>();
  const out: AiPreset[] = [];
  for (const item of raw) {
    const a = (item && typeof item === 'object' ? item : {}) as Partial<AiPreset>;
    const id = typeof a.id === 'string' ? a.id.trim() : '';
    const prompt = typeof a.prompt === 'string' ? a.prompt : '';
    if (!id || !prompt.trim() || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : id,
      prompt,
      language: typeof a.language === 'string' && langs.includes(a.language) ? a.language : 'auto',
    });
  }
  return out;
}

/** 自定义 LLM 连接配置清洗：丢缺 id/baseUrl 的坏条目，id 去重 */
export function normLlmProfiles(raw: unknown): LlmProfile[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LlmProfile[] = [];
  for (const item of raw) {
    const a = (item && typeof item === 'object' ? item : {}) as Partial<LlmProfile>;
    const id = typeof a.id === 'string' ? a.id.trim() : '';
    const baseUrl = typeof a.baseUrl === 'string' ? a.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!id || !baseUrl || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : id,
      baseUrl,
      model: typeof a.model === 'string' ? a.model.trim() : '',
    });
  }
  return out;
}

/** 预设语言 → 系统提示词指令片段 */
export function presetLanguageDirective(lang: string): string {
  if (lang === 'zh') return '请始终用简体中文回复。';
  if (lang === 'en') return 'Always reply in English.';
  if (lang === 'ja') return '常に日本語で返答してください。';
  return '';
}

/** 纯函数：agent 命令配置清洗（去空行/坏字段，坏条目丢弃） */
function normAgents(raw: unknown): AgentProfile[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((a): Partial<AgentProfile> => (a && typeof a === 'object' ? (a as Partial<AgentProfile>) : {}))
    .map((a) => ({
      id: typeof a.id === 'string' ? a.id.trim() : '',
      name: typeof a.name === 'string' ? a.name.trim() : '',
      command: typeof a.command === 'string' ? a.command.trim() : '',
      args: Array.isArray(a.args)
        ? a.args.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : [],
    }))
    .filter((a) => a.id && a.command)
    .map((a) => ({ id: a.id, name: a.name || a.id, command: a.command, args: a.args }));
}

/** 显示器锚点清洗：display 必须非空，fx/fy 收敛到 [0,1] */
function normAnchor(v: unknown): { display: string; fx: number; fy: number } | null {
  const a = v && typeof v === 'object' ? (v as { display?: unknown; fx?: unknown; fy?: unknown }) : null;
  if (!a) return null;
  const display = typeof a.display === 'string' ? a.display.trim() : '';
  if (!display) return null;
  const f = (x: unknown): number =>
    typeof x === 'number' && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
  return { display, fx: f(a.fx), fy: f(a.fy) };
}

const numberOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** 纯函数：设置缺省/越界修复，便于冒烟测试 */
export function normalizeSettings(raw: RawAppSettings | null | undefined): AppSettings {
  const s = raw ?? {};
  return {
    pets: (s.pets ?? []).map((p) => ({
      id: p.id ?? '',
      petpack: p.petpack ?? null,
      displayName:
        typeof p.displayName === 'string' && p.displayName.trim()
          ? p.displayName.trim()
          : null,
      x: numberOrNull(p.x),
      y: numberOrNull(p.y),
      scale: Math.min(3, Math.max(0.2, finiteOr(p.scale, 1))),
      lockPosition: !!p.lockPosition,
      roamEnabled: p.roamEnabled !== false,
      soundEnabled: p.soundEnabled !== false,
      bubbleEnabled: p.bubbleEnabled !== false,
      ambientEnabled: p.ambientEnabled !== false,
      flingEnabled: p.flingEnabled !== false,
      gazeEnabled: p.gazeEnabled !== false,
      typingEnabled: p.typingEnabled === true,
      musicEnabled: p.musicEnabled === true,
      beatAction: normBeatAction(p.beatAction),
      beatStyle: normBeatStyle(p.beatStyle),
      followEnabled: p.followEnabled === true,
      groundEnabled: p.groundEnabled !== false,
      chatEnabled: p.chatEnabled !== false,
      anchor: normAnchor(p.anchor),
      personaPreset: typeof p.personaPreset === 'string' && p.personaPreset.trim() ? p.personaPreset.trim() : null,
      outfitIndex: Math.max(0, Math.round(finiteOr(p.outfitIndex, 0))),
      alwaysOnTop: p.alwaysOnTop !== false,
      walkFreq: normWalkFreq(p.walkFreq),
      walkSpeed: Math.min(200, Math.max(20, finiteOr(p.walkSpeed, 55))),
    })),
    volume: Math.min(1, Math.max(0, finiteOr(s.volume, 0.6))),
    sfxEnabled: s.sfxEnabled !== false,
    bubbleMs: Math.min(10_000, Math.max(500, finiteOr(s.bubbleMs, 2600))),
    gravity: Math.min(8000, Math.max(1000, finiteOr(s.gravity, 3000))),
    bounceRestitution: Math.min(0.8, Math.max(0, finiteOr(s.bounceRestitution, 0.45))),
    flingMinSpeed: Math.min(500, Math.max(100, finiteOr(s.flingMinSpeed, 220))),
    ambientIntervalSec: Math.min(360, Math.max(15, Math.round(finiteOr(s.ambientIntervalSec, 60)))),
    agentNotify: {
      enabled: s.agentNotify?.enabled === true,
      port: Math.min(65535, Math.max(1024, Math.round(finiteOr(s.agentNotify?.port, 7422)))),
      token: typeof s.agentNotify?.token === 'string' ? s.agentNotify.token : '',
    },
    agents: normAgents(s.agents),
    aiPresets: normAiPresets(s.aiPresets),
    llmProfiles: normLlmProfiles(s.llmProfiles),
    asrEngine: normAsrEngine(s.asrEngine),
    uiTheme: normUiTheme(s.uiTheme),
    reactSense: Math.min(10, Math.max(1, Math.round(finiteOr(s.reactSense, 5)))),
    reminders: normReminders(s.reminders),
    quietMode: { until: Math.max(0, finiteOr(s.quietMode?.until, 0)), keepAlarms: s.quietMode?.keepAlarms !== false },
    alwaysOnTop: s.alwaysOnTop !== false,
  };
}

/**
 * 读设置。只有「文件不存在」会由 Rust 侧当作默认配置；读取/解析失败会抛出来。
 *
 * 不能在这里静默回退默认值：一次瞬时 IO 失败会被当成"用户配置就是默认值"，
 * 桌宠按默认位置/缩放显示，看起来像设置丢了。需要容错的调用方自己 catch
 * 并决定怎么提示（而不是假装读到了）。
 */
export async function loadSettings(): Promise<AppSettings> {
  return normalizeSettings(await invoke<RawAppSettings>('get_settings'));
}

/** 合并内置皮肤（/petskins/index.json）与用户皮肤（Rust 列出 appData/petskins） */
export async function loadPackList(): Promise<PackEntry[]> {
  const packs: PackEntry[] = [];
  let users: UserPackInfo[] = [];
  try {
    users = await invoke<UserPackInfo[]>('list_user_petpacks');
  } catch {
    // Rust 侧不可用时忽略（如浏览器里开发调试）
  }
  const usedIds = new Set(users.map((u) => u.id));
  try {
    const res = await fetch('/petskins/index.json');
    const index = (await res.json()) as {
      packs: Array<{ id: string; dir: string; name: string; engine: PetEngineKind }>;
    };
    for (const p of index.packs) {
      if (usedIds.has(p.id)) continue; // 用户包覆盖同名内置包
      packs.push({
        id: p.id,
        name: p.name,
        engine: p.engine,
        source: 'builtin',
        baseUrl: `/petskins/${p.dir}/`,
      });
    }
  } catch {
    // 内置索引缺失时只展示用户包
  }
  for (const u of users) {
    packs.push({
      id: u.id,
      name: u.name,
      engine: u.engine as PetEngineKind,
      source: 'user',
      baseUrl: userPackBaseUrl(u.path, convertFileSrc),
      dirPath: u.path,
      generated: u.generated,
      importedAt: u.importedAt ?? null,
    });
  }
  return packs;
}

/** 纯函数：清单结构与 parts 校验（便于单测） */
export function validateManifest(m: PetpackManifest): PetpackManifest {
  if (!m.id || !m.engine) throw new Error('petpack.json 缺少 id/engine 字段');
  if (!m.animations?.idle) throw new Error('petpack.json 缺少 idle 动画映射');
  if (m.engine === 'live2d' && !m.entry) throw new Error('live2d 皮肤缺少 entry 字段');
  if (m.engine === 'sprite' && !m.sprite) throw new Error('sprite 皮肤缺少 sprite 字段');
  if (
    m.displayScale !== undefined &&
    !(typeof m.displayScale === 'number' && Number.isFinite(m.displayScale) && m.displayScale > 0 && m.displayScale <= 4)
  ) {
    throw new Error('displayScale 必须为 (0, 4] 内的数值');
  }
  if (m.sprite) {
    // 帧尺寸/列数非法（0、负数、小数）会让 fitScale 得到 Infinity、切帧错位，
    // 在加载入口就拒绝（走 loadPack 的降级换肤），而不是渲染出坏窗口
    const { frameW, frameH, cols } = m.sprite;
    if (![frameW, frameH, cols].every((n) => Number.isInteger(n) && n > 0)) {
      throw new Error('sprite.frameW/frameH/cols 必须为正整数');
    }
  }
  for (const part of m.sprite?.parts ?? []) {
    if (!part.sheet || !part.frameW || !part.frameH || !part.cols) {
      throw new Error('sprite.parts 缺少 sheet/frameW/frameH/cols');
    }
    if (!Number.isFinite(part.offsetX) || !Number.isFinite(part.offsetY)) {
      throw new Error('sprite.parts 缺少 offsetX/offsetY');
    }
  }
  return m;
}

export async function fetchManifest(baseUrl: string): Promise<PetpackManifest> {
  const res = await fetch(`${baseUrl}petpack.json`);
  if (!res.ok) throw new Error(`petpack.json 加载失败: HTTP ${res.status}`);
  return validateManifest((await res.json()) as PetpackManifest);
}

/**
 * 解析皮肤包内资源 URL。
 * 注意：asset 协议 URL 的路径是整体 encodeURIComponent 的（'/' -> '%2F'），
 * 不能用标准 URL 相对解析（会把整段路径当单个 segment），统一字符串拼接。
 * 内置包 baseUrl 是同源相对路径，拼接后由浏览器基于页面 origin 解析。
 */
export function resolveUrl(rel: string, baseUrl: string): string {
  return `${baseUrl}${rel}`;
}

/**
 * 用户包的 asset 基础 URL（convertFileSrc 注入以便单测）。
 * convertFileSrc 把整段路径 encodeURIComponent（'/' → '%2F'）：若结尾斜杠也被编码，
 * 模型 URL 里就不存在任何字面 '/'，pixi-live2d-display 内部用 url.resolve 做
 * 相对解析时会把整个目录当单个 segment 丢掉（moc3/贴图/动作/语音全部 404）。
 * 因此先去掉尾部斜杠、编码后再补一个字面 '/'。
 */
export function userPackBaseUrl(rawPath: string, convert: (p: string) => string): string {
  return convert(rawPath.replace(/\\/g, '/').replace(/\/+$/, '')) + '/';
}

/**
 * 皮肤缩略图：sprite → sheet 第一帧绘制成 dataURL；
 * live2d → model3.json 的第一张贴图 URL。
 */
export async function packThumb(pack: PackEntry): Promise<string | null> {
  const m = await fetchManifest(pack.baseUrl);
  if (m.engine === 'sprite' && m.sprite) {
    const sp = m.sprite;
    // 跨源（asset://）图源必须带 CORS 属性，否则画布被污染、toDataURL 抛错
    const loadImg = (url: string) =>
      new Promise<HTMLImageElement>((res, rej) => {
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => res(im);
        im.onerror = () => rej(new Error('sheet 加载失败'));
        im.src = url;
      });
    const img = await loadImg(resolveUrl(sp.sheet, pack.baseUrl));
    // 列表缩略图没必要按原帧尺寸生成（高清皮肤 600x800+），限制到 ~256px
    const scale = Math.min(1, 256 / sp.frameW, 350 / sp.frameH);
    const tw = Math.max(1, Math.round(sp.frameW * scale));
    const th = Math.max(1, Math.round(sp.frameH * scale));
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    const g = c.getContext('2d')!;
    g.imageSmoothingEnabled = true;
    g.drawImage(img, 0, 0, sp.frameW, sp.frameH, 0, 0, tw, th);
    // 合成部件层（取第 0 帧，即 idle 起始帧）
    for (const part of sp.parts ?? []) {
      const pimg = await loadImg(resolveUrl(part.sheet, pack.baseUrl));
      g.drawImage(
        pimg,
        0,
        0,
        part.frameW,
        part.frameH,
        part.offsetX * scale,
        part.offsetY * scale,
        part.frameW * scale,
        part.frameH * scale,
      );
    }
    return c.toDataURL();
  }
  if (m.engine === 'live2d' && m.entry) {
    const m3 = await fetch(resolveUrl(m.entry, pack.baseUrl)).then((r) => r.json());
    const tex = m3?.FileReferences?.Textures?.[0];
    if (typeof tex === 'string') return resolveUrl(tex, pack.baseUrl);
  }
  return null;
}
