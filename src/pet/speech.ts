/**
 * 动森式说话声（Animalese）：自建语音库（tools/build_bank.py 同源，见
 * F:\Codefiles\animalese 项目）—— 每个无声调拼音音节一条定高人声录音
 * （Edge TTS + PSOLA 压平 360Hz），assets/speech/：
 * - bank.f32：48kHz 单声道 PCM，全部单元首尾相接（浏览器端装配成 AudioBuffer）
 * - bank.json：{"hz", "units": {音节: [起点秒, 时长秒]}}
 * - readings.json：{"音节+调": 汉字串}，加载时反查 汉字 → [音节, 调]
 * 播放：BufferSource 切片 + playbackRate 八点曲线 —— 基准音高(每宠) × 普通话调形
 * × 短语语调（句首抬高、逐字缓降、疑问句尾升、感叹句更响）× 逐音节随机；
 * 停顿符后留静音，落后丢非句尾字保住与打字机的同步。
 * 库未就绪/加载失败/未解锁时回退 sfx.ts 的共振峰合成（babbleText）。
 */
import { audioOut, babblePauseMs, babbleTimeline, babbleText, registerBabble, stopBabble, unregisterBabble, voicePitchFactor, type BabbleHandle } from './sfx.ts';
/** 每个声调的半音轮廓（按时长插值，占 TONE_AMOUNT）；5 = 轻声。本项目自定值 */
const TONES: Record<number, number[]> = { 1: [0.7, 0.7], 2: [-0.5, 1.5], 3: [-0.9, -1.6, -0.5], 4: [1.5, -1.1], 5: [-0.7, -0.7] };
const TONE_AMOUNT = 0.4;
const GAIN = 0.5;
/** 每秒最多起多少个音节（库音节约 90ms，快过打字时靠它限速） */
const UPS = 12;
/** 落后超过 2×MAX_LAG 秒的非句尾音节直接丢：保住句尾和打字机的同步 */
const MAX_LAG = 0.9;
/** 库 PCM 采样率（bank.f32 固定 48kHz） */
const BANK_SR = 48000;
/** 引擎基准音高（pitch=1 时）：库 360Hz 播放速率 ~1.17，幼但不刺 */
const BASE_HZ = 420;
/** 拉丁字母/数字 → 最近的汉语音节（gibberish 本就是目的，按字母名近似） */
const LATIN: Record<string, string> = {
  a: 'a', b: 'bi', c: 'xi', d: 'di', e: 'e', f: 'fu', g: 'ji', h: 'he', i: 'ai', j: 'jie', k: 'ke',
  l: 'le', m: 'mo', n: 'en', o: 'ou', p: 'pi', q: 'qiu', r: 'ri', s: 'si', t: 'te', u: 'wu',
  v: 'wei', w: 'wa', x: 'xi', y: 'wai', z: 'zei',
  '0': 'ling', '1': 'yi', '2': 'er', '3': 'san', '4': 'si', '5': 'wu', '6': 'liu', '7': 'qi', '8': 'ba', '9': 'jiu',
};

export type SpeechEvent =
  | { kind: 'unit'; key: string; tone: number; t0: number; pos: number; of: number; end: string }
  | { kind: 'pause'; ch: string; t0: number };

/**
 * 纯函数：文本 + 打字机逐字时刻 → 按字符顺序的事件表。
 * 汉字按读音表出音节；拉丁/数字按字母名近似；其余字符静默跳过；
 * 停顿符结束当前短语（短语内所有音节共享该停顿符作为语调判定 u.end）。
 */
export function buildUnits(
  cps: string[],
  starts: number[],
  chars: ReadonlyMap<string, [string, number]>,
): SpeechEvent[] {
  const events: SpeechEvent[] = [];
  let phrase: Array<{ key: string; tone: number; t0: number }> = [];
  let endPause = '';
  const flush = (): void => {
    const of = phrase.length;
    phrase.forEach((u, i) =>
      events.push({ kind: 'unit', key: u.key, tone: u.tone, t0: u.t0, pos: i, of, end: endPause }),
    );
    phrase = [];
    endPause = '';
  };
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i]!;
    const t0 = (starts[i] ?? 0) / 1000;
    // 停顿符与打字机查同一张表（babblePauseMs）：各查各的表时，ASCII 句点会让语音
    // 每个点落后约 0.37 秒，长句 accumulative 落后后被整段丢音节
    if (babblePauseMs(ch, cps[i - 1], cps[i + 1]) !== undefined) {
      endPause = ch;
      flush();
      events.push({ kind: 'pause', ch, t0 });
      continue;
    }
    const han = chars.get(ch);
    if (han) phrase.push({ key: han[0], tone: han[1], t0 });
    else if (/[a-zA-Z0-9]/.test(ch)) phrase.push({ key: LATIN[ch.toLowerCase()] ?? 'a', tone: 1, t0 });
  }
  flush();
  return events;
}

/* ---------- 语音库加载 ---------- */

/**
 * 语音库。`bytes` 只在装配成 AudioBuffer 之前需要：装配完立即置 null 释放，
 * 否则 12.4MB 的原始 PCM 会跟着每只桌宠窗口常驻（6 只白占 ~75MB）。
 */
let bank: { hz: number; units: Map<string, [number, number]>; bytes: ArrayBuffer | null } | null = null;
let chars: Map<string, [string, number]> | null = null;
let buffer: AudioBuffer | null = null;
let loading: Promise<boolean> | null = null;
let failed = false;

function bankUrl(name: string): string {
  return new URL(`speech/${name}`, document.baseURI).href;
}

async function load(): Promise<boolean> {
  if (bank && chars) return true;
  if (failed) return false;
  loading ??= (async () => {
    try {
      const [manifest, table, audio] = await Promise.all([
        fetch(bankUrl('bank.json')).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
        fetch(bankUrl('readings.json')).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
        fetch(bankUrl('bank.f32')).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`)))),
      ]);
      bank = {
        hz: manifest.hz,
        units: new Map(Object.entries(manifest.units) as Array<[string, [number, number]]>),
        bytes: audio,
      };
      chars = new Map();
      for (const [k, chs] of Object.entries(table as Record<string, string>)) {
        const key = k.slice(0, -1);
        const tone = Number(k.slice(-1));
        if (!key || !Number.isFinite(tone)) continue;
        for (const ch of chs) if (!chars.has(ch)) chars.set(ch, [key, tone]);
      }
      return true;
    } catch (e) {
      console.error('说话声库没能载入，回退合成拟声:', e);
      failed = true;
      return false;
    }
  })();
  return loading;
}

/* ---------- 播放 ---------- */

/** 播一句台词的"动物语"（PetApp 里 babbleText 的替身）：同步先掐上一段，库就绪走采样切片，否则回退合成 */
export async function speakLine(text: string): Promise<void> {
  // 声库首次加载要等一会：掐上一段放在 await 之后——放在前面的话，
  // 加载期间并发的两次 speakLine（聊天句 + 反馈台词）都会通过并叠音
  if (!text || !(await load())) {
    stopBabble();
    babbleText(text);
    return;
  }
  stopBabble();
  const out = audioOut();
  if (!out || !bank || !chars) {
    babbleText(text);
    return;
  }
  if (!buffer) {
    const raw = bank.bytes;
    if (!raw) {
      babbleText(text);
      return;
    }
    try {
      // bank.f32 是裸 float32 PCM：装配成 AudioBuffer（浏览器没法 decodeAudioData 裸 PCM）
      const f32 = new Float32Array(raw);
      buffer = out.ctx.createBuffer(1, f32.length, BANK_SR);
      buffer.copyToChannel(f32, 0);
      // AudioBuffer 已是独立副本，原始 PCM 不必再留（见 bank 的注释）
      bank.bytes = null;
    } catch (e) {
      console.error('说话声库没能装配:', e);
      failed = true;
      babbleText(text);
      return;
    }
  }
  const { cps, starts } = babbleTimeline(text);
  const events = buildUnits(cps, starts, chars);
  if (!events.length) {
    babbleText(text);
    return;
  }
  const { ctx, master } = out;
  const rate0 = (BASE_HZ * voicePitchFactor()) / bank.hz;
  // 声音时钟：音节限速 + 停顿静音（连续停顿叠加）+ 落后丢字（保句尾与打字机同步）
  const now0 = ctx.currentTime + 0.02;
  let last = -Infinity;
  let end = 0;
  let gap = 0;
  let free = 0;
  for (const ev of events) {
    if (ev.kind === 'pause') {
      // 停顿时长取打字机的同一张表（秒）
      gap += (babblePauseMs(ev.ch) ?? 0) / 1000;
      free = end + gap;
      continue;
    }
    const raw = bank.units.get(ev.key);
    if (!raw) continue;
    const [off, lenRaw] = raw;
    const len = lenRaw / rate0;
    const now = now0 + ev.t0;
    const t = Math.max(now, last + 1 / UPS, free);
    const lag = t - now;
    const isFinal = ev.pos >= ev.of - 2;
    if (!isFinal && lag > 2 * MAX_LAG) continue; // 落太远：非句尾音节让位
    last = t;
    end = Math.max(end, t + len);
    gap = 0;
    free = end;
    // 语调（本项目自定参数）：句首抬 0.7 半音、逐音节缓降 0.05、随机 ±0.2；
    // 疑问句倒数第二字 +1.2、末字 +1.8 且尾音上扬弯 2.5 半音；感叹句 +0.9 且更响
    const q = /[?？]/.test(ev.end);
    const ex = /[!！]/.test(ev.end);
    const isLast = ev.pos === ev.of - 1;
    let st = (ev.pos === 0 ? 0.7 : 0) - 0.05 * ev.pos + (Math.random() - 0.5) * 0.4 + (ex ? 0.9 : 0);
    let bend = 0;
    if (q && ev.pos === ev.of - 2) st += 1.2;
    if (q && isLast) {
      st += 1.8;
      bend = 2.5;
    }
    if (/…/.test(ev.end) && isLast) st -= 0.6;
    const tone = ev.tone ? (TONES[ev.tone] ?? [0, 0]) : [0, 0];
    const curve = new Float32Array(8);
    for (let k = 0; k < 8; k++) {
      const p = k / 7;
      const x = p * (tone.length - 1);
      const a = Math.floor(x);
      const b = Math.min(tone.length - 1, a + 1);
      const ts = (tone[a]! + (tone[b]! - tone[a]!) * (x - a)) * TONE_AMOUNT;
      curve[k] = rate0 * 2 ** ((st + ts + bend * p) / 12);
    }
    const src = ctx.createBufferSource();
    const g = ctx.createGain();
    src.buffer = buffer;
    src.playbackRate.setValueCurveAtTime(curve, t, lenRaw / rate0);
    g.gain.value = GAIN * (ex ? 1.25 : 1);
    src.connect(g);
    g.connect(master);
    src.start(t, off, lenRaw);
    const h: BabbleHandle = { o: src, g };
    registerBabble(h);
    src.onended = () => unregisterBabble(h);
  }
}
