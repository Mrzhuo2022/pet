/**
 * 提醒铃声：纯 WebAudio 合成（参考 BUG Clicker SoundKit.alert 的四类铃声），
 * 启动时合成一次 WAV dataURL，经 voiceBus 播放（统一语音互斥与音量管线）。
 */
import { voiceBus } from './voiceBus';
import type { RemindKind } from './reminders';

const SR = 22050;

interface Note {
  /** 频率 Hz */
  f: number;
  /** 开始秒 */
  t: number;
  /** 时长秒 */
  d: number;
  /** 波形 */
  wave?: 'sine' | 'triangle';
  /** 峰值音量 0-1 */
  gain?: number;
  /** 淡入秒（soft 用慢攻击） */
  attack?: number;
}

const BELLS: Note[] = [
  { f: 1568, t: 0, d: 0.5, gain: 0.5 },
  { f: 1975, t: 0, d: 0.5, gain: 0.22 },
  { f: 1568, t: 0.4, d: 0.6, gain: 0.45 },
  { f: 1975, t: 0.4, d: 0.6, gain: 0.2 },
];
const MARIMBA: Note[] = [
  { f: 523, t: 0, d: 0.22, wave: 'triangle', gain: 0.55 },
  { f: 659, t: 0.16, d: 0.22, wave: 'triangle', gain: 0.55 },
  { f: 784, t: 0.32, d: 0.34, wave: 'triangle', gain: 0.55 },
];
const SOFT: Note[] = [
  { f: 440, t: 0, d: 0.42, gain: 0.4, attack: 0.12 },
  { f: 554, t: 0.2, d: 0.42, gain: 0.4, attack: 0.12 },
  { f: 659, t: 0.4, d: 0.5, gain: 0.4, attack: 0.12 },
];
const CHIME: Note[] = [
  { f: 1319, t: 0, d: 0.28, gain: 0.45 },
  { f: 1047, t: 0.22, d: 0.42, gain: 0.45 },
];

const BY_KIND: Record<RemindKind, Note[]> = {
  alarm: BELLS,
  pill: MARIMBA,
  water: SOFT,
  todo: CHIME,
};

/** 合成一段 PCM（各 note 叠加 + 指数衰减包络） */
function render(notes: Note[]): Float32Array {
  const total = notes.reduce((m, n) => Math.max(m, n.t + n.d), 0);
  const out = new Float32Array(Math.ceil(total * SR) + SR / 10);
  for (const n of notes) {
    const start = Math.floor(n.t * SR);
    const len = Math.floor(n.d * SR);
    const attack = Math.floor((n.attack ?? 0.005) * SR);
    const g = n.gain ?? 0.5;
    for (let i = 0; i < len && start + i < out.length; i++) {
      const t = i / SR;
      let env = Math.pow(1 - t / n.d, 1.8);
      if (i < attack) env *= i / attack;
      const phase = 2 * Math.PI * n.f * t;
      const v = n.wave === 'triangle' ? (2 / Math.PI) * Math.asin(Math.sin(phase)) : Math.sin(phase);
      out[start + i] += v * env * g;
    }
  }
  return out;
}

function toWavDataUrl(pcm: Float32Array): string {
  const n = pcm.length;
  const data = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(data);
  const w = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, SR, true);
  dv.setUint32(28, SR * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  w(36, 'data');
  dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    dv.setInt16(44 + i * 2, Math.max(-32767, Math.min(32767, Math.round(pcm[i]! * 32767))), true);
  }
  // 小段二进制 → base64（避免 btoa 对大数组超栈）
  const bytes = new Uint8Array(data);
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:audio/wav;base64,${btoa(bin)}`;
}

let urls: Record<RemindKind, string> | null = null;

function ensureUrls(): Record<RemindKind, string> {
  if (!urls) {
    const build = (k: RemindKind): string => toWavDataUrl(render(BY_KIND[k]));
    urls = { alarm: build('alarm'), pill: build('pill'), water: build('water'), todo: build('todo') };
  }
  return urls;
}

/** 播放某类提醒铃声（走 voiceBus 互斥；静音/音量 0 时跳过） */
export function playRemindSound(kind: RemindKind, volume: number, enabled: boolean): void {
  if (!enabled || volume <= 0) return;
  voiceBus.play(ensureUrls()[kind], volume * 0.9);
}
