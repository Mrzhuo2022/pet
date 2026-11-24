/**
 * 动森风格互动音效（Animalese 拟声）：全部由 Web Audio 现场合成，零音频素材。
 * "动物语"不是哔哔声——ACNH 的做法是音高被随机调过的"人声"音节。这里用共振峰合成模拟：
 * 锯齿波（声带）→ F1/F2 双带通（声道共鸣 = 元音音色）→ 辅音噪声起爆；
 * 音高按说话节奏逐音节乱跳（陈述句缓降/疑问句尾升），打字机动画与之共用同一时间表。
 */

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let panner: StereoPannerNode | null = null;
let noiseBuf: AudioBuffer | null = null;
/** 持续噪声缓冲（呼噜用，1s）：与 syllable 的 0.05s 辅音缓冲分开。
 *  共享时 babble 先跑过会把缓冲缩到 0.05s，snore 的随机偏移越界被钳到末端=无声 */
let noiseLongBuf: AudioBuffer | null = null;
/** 总开关（全局设置 sfxEnabled）与音量（沿用全局音量） */
let enabled = true;
let volume = 0.6;
/** 浏览器自动播放策略：首次用户手势后才出声（PetApp 在 pointerdown 里 unlock） */
let unlocked = false;

const R = (a: number, b: number): number => a + Math.random() * (b - a);

function ready(): AudioContext | null {
  if (!enabled) return null;
  if (!ctx) {
    const C = window.AudioContext;
    if (!C) return null;
    ctx = new C();
    master = ctx.createGain();
    master.gain.value = volume;
    // 压缩器兜底：多音叠加时防削波；立体声声像：桌宠在屏幕左/右侧时声音偏那一侧（Coopanion 同款）
    const comp = ctx.createDynamicsCompressor();
    if (ctx.createStereoPanner) {
      panner = ctx.createStereoPanner();
      master.connect(panner);
      panner.connect(comp);
    } else {
      master.connect(comp);
    }
    comp.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  return ctx;
}

/** 声像状态：目标值 ±PAN_MAX，应用时平滑过渡 */
const PAN_MAX = 0.5;
let pan = 0;

/** 桌宠在屏幕上的相对位置（-1 左 … 1 右）→ 声像；幅度压到 ±0.5 免得远端太弱 */
export function setPan(v: number): void {
  const target = Math.max(-PAN_MAX, Math.min(PAN_MAX, v));
  if (Math.abs(target - pan) < 0.01) return;
  pan = target;
  if (ctx && panner) panner.pan.setTargetAtTime(pan, ctx.currentTime, 0.03);
}

/** 振荡器短音：f0→f1 指数滑频 + 快起慢落包络；filter>0 时再过低通。返回句柄供登记掐断 */
function tone(o: {
  type?: OscillatorType;
  f0: number;
  f1?: number;
  dur?: number;
  vol?: number;
  at?: number;
  attack?: number;
  filter?: number;
}): { o: OscillatorNode; g: GainNode } | null {
  const c = ready();
  if (!c || !master) return null;
  const { type = 'sine', f0, f1 = f0, dur = 0.1, vol = 0.12, at = 0, attack = 0.005, filter = 0 } = o;
  const t0 = c.currentTime + at;
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(f0, t0);
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(vol, t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  let node: AudioNode = osc;
  if (filter) {
    const bq = c.createBiquadFilter();
    bq.type = 'lowpass';
    bq.frequency.value = filter;
    osc.connect(bq);
    node = bq;
  }
  node.connect(g);
  g.connect(master);
  osc.start(t0);
  osc.stop(t0 + dur + 0.03);
  return { o: osc, g };
}

/** 元音共振峰对（a/e/i/o/u 的前两共振峰）：字码取模选"元音"，同字同元音 → 词感稳定 */
const VOWELS: Array<[number, number]> = [
  [730, 1090], // a
  [530, 1840], // e
  [270, 2290], // i
  [570, 840], // o
  [300, 870], // u
];

/**
 * 一个音节的人声合成：锯齿源（谐波丰富像声带）→ F1/F2 双带通（声道共鸣=元音）
 * → 包络；前置 20ms 高通噪声当辅音起爆。返回 {o,g} 供登记掐断。
 */
function syllable(
  fr: number,
  vowel: [number, number],
  at: number,
  dur: number,
): { o: OscillatorNode; g: GainNode } | null {
  const c = ready();
  if (!c || !master) return null;
  const t0 = c.currentTime + at;
  const osc = c.createOscillator();
  osc.type = 'sawtooth';
  osc.frequency.setValueAtTime(fr, t0);
  // 音节内轻微滑移：chirp 感
  osc.frequency.exponentialRampToValueAtTime(Math.max(40, fr * R(0.92, 1.06)), t0 + dur);
  const env = c.createGain();
  env.gain.setValueAtTime(0.0001, t0);
  env.gain.exponentialRampToValueAtTime(0.3, t0 + 0.012);
  env.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  env.connect(master);
  const formant = (f: number, q: number, amt: number): void => {
    const bq = c.createBiquadFilter();
    bq.type = 'bandpass';
    bq.frequency.value = f;
    bq.Q.value = q;
    const bg = c.createGain();
    bg.gain.value = amt;
    osc.connect(bq);
    bq.connect(bg);
    bg.connect(env);
  };
  formant(vowel[0], 6, 1);
  formant(vowel[1], 9, 0.5);
  // 辅音起爆：短促高通噪声
  if (!noiseBuf) {
    noiseBuf = c.createBuffer(1, Math.floor(c.sampleRate * 0.05), c.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  const ns = c.createBufferSource();
  ns.buffer = noiseBuf;
  const nf = c.createBiquadFilter();
  nf.type = 'highpass';
  nf.frequency.value = 2800;
  const ng = c.createGain();
  ng.gain.setValueAtTime(0.05, t0);
  ng.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.02);
  ns.connect(nf);
  nf.connect(ng);
  ng.connect(master);
  ns.start(t0, Math.random() * 0.02);
  ns.stop(t0 + 0.03);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
  return { o: osc, g: env };
}

/** 滤波噪声短音（呼噜/摩擦类质感）。返回句柄供登记掐断 */
function noise(o: {
  type?: BiquadFilterType;
  f0: number;
  f1?: number;
  dur?: number;
  vol?: number;
  at?: number;
  attack?: number;
}): void {
  const c = ready();
  if (!c || !master) return;
  if (!noiseLongBuf) {
    noiseLongBuf = c.createBuffer(1, c.sampleRate, c.sampleRate);
    const d = noiseLongBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  const { type = 'bandpass', f0, f1 = f0, dur = 0.2, vol = 0.1, at = 0, attack = 0.01 } = o;
  const t0 = c.currentTime + at;
  const s = c.createBufferSource();
  const bq = c.createBiquadFilter();
  const g = c.createGain();
  s.buffer = noiseLongBuf;
  bq.type = type;
  bq.frequency.setValueAtTime(f0, t0);
  bq.frequency.exponentialRampToValueAtTime(Math.max(40, f1), t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(vol, t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  s.connect(bq);
  bq.connect(g);
  g.connect(master);
  // 偏移钳制在缓冲内：保证整段 dur 都有噪声可播（越界会被 Web Audio 钳到末端=静音/截断）
  const maxOffset = Math.max(0, noiseLongBuf.duration - dur - 0.03);
  s.start(t0, Math.random() * maxOffset);
  s.stop(t0 + dur + 0.03);
}

const VOICES = {
  /**
   * 动物语音节（ACNH 风变调）：字码定元音（同字同元音，词感稳定），
   * 音高 = 每宠声线 × 句内语调（陈述缓降/疑问尾升）× 说话式随机抖动 —— 逐音节乱跳，
   * 这才是"变调"：不是音阶旋律，是人说话的音高起伏。
   */
  babble(ch: string, at = 0, i = 0, total = 1, question = false): void {
    const cp = ch.codePointAt(0) ?? 0;
    const vowel = VOWELS[cp % VOWELS.length]!;
    const t = total > 1 ? i / (total - 1) : 0;
    const semi = question ? (t < 0.65 ? -0.5 : ((t - 0.65) / 0.35) * 3) : 1 - t * 2;
    const contour = Math.pow(2, semi / 12);
    const fr = 460 * voicePitch * contour * R(0.88, 1.22);
    const h = syllable(fr, vowel, at, R(0.05, 0.075));
    if (h) {
      liveBabble.add(h);
      h.o.onended = () => liveBabble.delete(h);
    }
  },
  /** 倾听开始（两声上行）/ 结束（两声下行） */
  listenStart(): void {
    tone({ f0: 880, dur: 0.12, vol: 0.1 });
    tone({ f0: 1320, dur: 0.16, vol: 0.1, at: 0.1 });
  },
  listenEnd(): void {
    tone({ f0: 1320, dur: 0.1, vol: 0.09 });
    tone({ f0: 990, dur: 0.16, vol: 0.09, at: 0.09 });
  },
  /** 思考：两声低音哼鸣 */
  think(): void {
    tone({ type: 'triangle', f0: 330, f1: 360, dur: 0.12, vol: 0.08 });
    tone({ type: 'triangle', f0: 392, f1: 470, dur: 0.16, vol: 0.08, at: 0.14 });
  },
  /** 气泡弹出 */
  pop(): void {
    tone({ f0: 240, f1: 720, dur: 0.07, vol: 0.14 });
  },
  /** 任务完成：三连上行闪光 */
  sparkle(): void {
    [1568, 2093, 2637].forEach((fr, i) => tone({ f0: fr, dur: 0.25, vol: 0.06, at: i * 0.06 }));
  },
  /** 开心：两声上扬 */
  happy(): void {
    tone({ type: 'triangle', f0: 660, f1: 700, dur: 0.1, vol: 0.14 });
    tone({ type: 'triangle', f0: 990, f1: 1050, dur: 0.14, vol: 0.14, at: 0.09 });
  },
  /** 失败/难过：两声下行 */
  sad(): void {
    tone({ type: 'triangle', f0: 440, f1: 392, dur: 0.3, vol: 0.13 });
    tone({ type: 'triangle', f0: 392, f1: 262, dur: 0.55, vol: 0.13, at: 0.3 });
  },
  /** 睡觉呼噜：低通噪声慢起慢落（Coopanion 同款音色） */
  snore(): void {
    noise({ type: 'lowpass', f0: 250, f1: 700, dur: 0.7, vol: 0.09, attack: 0.35 });
  },
  /** 选中确认 */
  select(): void {
    tone({ type: 'triangle', f0: 520, f1: 1040, dur: 0.1, vol: 0.12 });
  },
  /** 轻点 */
  poke(): void {
    tone({ f0: 320, f1: 200, dur: 0.09, vol: 0.16 });
  },
};

export type SfxName = keyof typeof VOICES;

/** 每只桌宠自己的声线高度（Coopanion voice.pitch 概念，PetApp 按 petId 派生设置） */
let voicePitch = 1;

/** 在途拟声登记：stopBabble 掐断用（合成音节与语音库切片都登记到这里） */
export type BabbleHandle = { o: { stop(when?: number): void }; g: GainNode };
const liveBabble = new Set<BabbleHandle>();

/** 登记/注销一个在途拟声（speech.ts 的库切片也走这里，统一被 stopBabble 收声） */
export function registerBabble(h: BabbleHandle): void {
  liveBabble.add(h);
}

export function unregisterBabble(h: BabbleHandle): void {
  liveBabble.delete(h);
}

/** 输出总线（含开关/解锁判定）；null = 当前不发声（语音库引擎据此回退合成） */
export function audioOut(): { ctx: AudioContext; master: GainNode } | null {
  if (!enabled || !unlocked) return null;
  const c = ready();
  return c && master ? { ctx: c, master } : null;
}

/** 每宠声线系数（0.75–1.4）：语音库基准 400Hz × 此系数 = 该宠的说话音高 */
export function voicePitchFactor(): number {
  return voicePitch;
}

/**
 * 掐断在途的动物语拟声：已响的 20ms 淡出（避免硬切爆点），还没响的直接取消。
 * 场景：聊天/任务接管气泡时，上一段没读完的拟声立刻收声。
 */
export function stopBabble(): void {
  if (!ctx) {
    liveBabble.clear();
    return;
  }
  const t = ctx.currentTime;
  for (const { o, g } of liveBabble) {
    try {
      g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(0.0001, t, 0.02);
      o.stop(t + 0.08);
    } catch {
      /* 已 stop 过 */
    }
  }
  liveBabble.clear();
}

/**
 * "动物语"统一节拍（本项目自定步进）：汉字整步、拉丁字母快速带过、标点长停顿。
 * 打字机动画和拟声共用 babbleTimeline 的同一张时间表 → 声画逐字同步。
 */
export const BABBLE_CHAR_MS = 55;
/** 弱停顿（，、；：）与强停顿（。！？）的毫秒数 */
export const BABBLE_GAP_MS = 220;
export const BABBLE_STRONG_MS = 420;
const BABBLE_ELLIPSIS_MS = 180;
const BABBLE_TILDE_MS = 130;
const BABBLE_LATIN_MS = 22;
/** 短句下限：再短的台词打字也拉到这个时长内，看得见逐字过程（拟声同步放慢） */
export const BABBLE_MIN_MS = 560;
/** 超长句截断：打字/拟声整体提速到这个时长内，不无限拖 */
export const BABBLE_CAP_MS = 2800;
const BABBLE_LATIN_RE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\d\s'’-]/u;
const BABBLE_MAX = 30;
/** 停顿表（ms）——打字机与动森语音共用的唯一一张表，声画才逐字同步 */
export const BABBLE_GAP_TABLE: Record<string, number> = {
  '。': BABBLE_STRONG_MS, '．': BABBLE_STRONG_MS, '.': BABBLE_STRONG_MS,
  '!': BABBLE_STRONG_MS, '！': BABBLE_STRONG_MS,
  '?': BABBLE_STRONG_MS, '？': BABBLE_STRONG_MS, '…': BABBLE_ELLIPSIS_MS, '~': BABBLE_TILDE_MS, '～': BABBLE_TILDE_MS,
  ',': BABBLE_GAP_MS, '，': BABBLE_GAP_MS, '、': BABBLE_GAP_MS, ';': BABBLE_GAP_MS, '；': BABBLE_GAP_MS,
  ':': BABBLE_GAP_MS, '：': BABBLE_GAP_MS,
};

/** 这个字符是不是「停顿符」：是则返回停顿时长（ms），否则 undefined。
 *  夹在两个数字之间的 ASCII 句点是小数点（3.14），不算停顿 */
export function babblePauseMs(ch: string, prev?: string, next?: string): number | undefined {
  if (ch === '.' && isAsciiDigit(prev) && isAsciiDigit(next)) return undefined;
  return BABBLE_GAP_TABLE[ch];
}

function isAsciiDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

/** 一个字符占多少 ms：标点按表（强/弱停顿），拉丁字母快速带过，汉字整步 */
function charStepMs(ch: string, prev?: string, next?: string): number {
  const gap = babblePauseMs(ch, prev, next);
  if (gap !== undefined) return gap;
  // 小数点跟着数字走快速步（它不在拉丁字符集里，不单独处理会落回汉字整步）
  if (ch === '.' && isAsciiDigit(prev) && isAsciiDigit(next)) return BABBLE_LATIN_MS;
  return BABBLE_LATIN_RE.test(ch) ? BABBLE_LATIN_MS : BABBLE_CHAR_MS;
}

/** 逐字时间表：code point 数组 + 每个字出现的时刻（ms，相对开头）。
 * 短句把"发音字"的可见跨度放慢到 MIN（看得见逐字过程）；超长句整体提速到 CAP 内 */
export function babbleTimeline(text: string): { cps: string[]; starts: number[] } {
  const cps = Array.from(text);
  const starts: number[] = [];
  let t = 0;
  let lastVoiced = -1;
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i]!;
    starts.push(t);
    const step = charStepMs(ch, cps[i - 1], cps[i + 1]);
    if (babblePauseMs(ch, cps[i - 1], cps[i + 1]) === undefined) lastVoiced = i;
    t += step;
  }
  if (cps.length > 1) {
    // 可见跨度 = 最后一个发音字出现的时刻 + 一步（停顿符不算可见内容）
    const span = lastVoiced >= 0 ? starts[lastVoiced]! + BABBLE_CHAR_MS : t;
    const k = span < BABBLE_MIN_MS ? BABBLE_MIN_MS / span : t > BABBLE_CAP_MS ? BABBLE_CAP_MS / t : 1;
    if (k !== 1) {
      for (let i = 0; i < starts.length; i++) starts[i] = Math.round(starts[i] * k);
    }
  }
  return { cps, starts };
}

/** 打字机总时长（句气泡展示期 = 打字期 + 阅读期） */
export function babbleDurationMs(text: string): number {
  const { cps, starts } = babbleTimeline(text);
  return cps.length > 0 ? starts[starts.length - 1] + BABBLE_CHAR_MS : 0;
}

/** 播一句聊天文本的拟声（打字机展示期间调用；与逐字动画同一时间表）。
 * 起播前先掐掉在途的：连点台词时新一句顶掉旧的，避免多股拟声叠在一起 */
export function babbleText(text: string): void {
  stopBabble();
  if (!enabled || !unlocked) return;
  const { cps, starts } = babbleTimeline(text);
  // 疑问/感叹句尾音上扬（陈述句缓降），像真的在"说"
  const question = /[？?！!][」』”’）\]\s]*$/.test(text);
  // 语调按"发音字"的位置算（停顿符只占时不算音节，拉丁/数字按字母名发音）
  const voiced: number[] = [];
  for (let i = 0; i < cps.length; i++) if (!(cps[i]! in BABBLE_GAP_TABLE)) voiced.push(i);
  for (let k = 0; k < voiced.length && k < BABBLE_MAX; k++) {
    const i = voiced[k]!;
    VOICES.babble(cps[i]!, starts[i]! / 1000, k, voiced.length, question);
  }
}

export const sfx = {
  /** 首次用户手势后调用：解锁自动播放限制 */
  unlock(): void {
    unlocked = true;
    ready();
  },
  setEnabled(v: boolean): void {
    enabled = v;
  },
  /** 每只桌宠的声线高度（0.75–1.4，PetApp 按 petId 派生） */
  setVoicePitch(p: number): void {
    voicePitch = Math.min(1.4, Math.max(0.75, p));
  },
  setVolume(v: number): void {
    volume = Math.min(1, Math.max(0, v));
    if (master) master.gain.value = volume;
  },
  /** 播放一个预置音色；未解锁/关闭时静默跳过 */
  play(name: SfxName): void {
    if (!enabled || !unlocked) return;
    (VOICES as Record<string, (...a: unknown[]) => void>)[name]();
  },
};
