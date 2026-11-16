/**
 * 音乐节拍检测（从 BUG Clicker listen/beat.js 忠实移植的 TS 版，算法与常量一致）：
 * - Detector：底鼓频段（40–160Hz）能量 → spectral flux + 自适应阈值（均值+k·σ）
 *   + 长期能量 EMA 门限，输出 onset {strength, interval}；
 * - Tracker：8s onset 包络自相关估 BPM（70–181）+ 置信度锁拍 + 相位对齐，
 *   due() 预发拍（提前 0.14–0.32s 补偿动画延迟），BPM>142 自动减半拍。
 * 零依赖零随机（node --test 可加载）；时间单位秒，频谱为 0–1 归一化幅度。
 */

/** 灵敏度预设（low/mid/high） */
export interface SensePreset {
  k: number;
  floor: number;
  rel: number;
}

export const SENSE: Record<'low' | 'mid' | 'high', SensePreset> = {
  low: { k: 2.1, floor: 6, rel: 0.55 },
  mid: { k: 1.55, floor: 4, rel: 0.42 },
  high: { k: 1.1, floor: 2.5, rel: 0.28 },
};

/** 两次 onset 的最小间隔（防抖） */
export const MIN_GAP = 0.26;
const HIST_S = 1.4;
const LOUD_H = 0.006;

/** 底鼓频段均值（40–160Hz）。freqPerBin = sampleRate / fftSize */
export function lowEnergy(spec: ArrayLike<number>, freqPerBin: number): number {
  const s = Math.max(1, Math.floor(40 / freqPerBin));
  const h = Math.max(s + 1, Math.ceil(160 / freqPerBin));
  let sum = 0;
  let n = 0;
  for (let i = s; i <= h && i < spec.length; i++) {
    sum += spec[i]!;
    n++;
  }
  return n ? sum / n : 0;
}

/** 任意频段均值（游戏音效检测用 80–6000Hz） */
export function bandEnergy(spec: ArrayLike<number>, freqPerBin: number, from: number, to: number): number {
  const s = Math.max(1, Math.floor(from / freqPerBin));
  const h = Math.max(s + 1, Math.ceil(to / freqPerBin));
  let sum = 0;
  let n = 0;
  for (let i = s; i <= h && i < spec.length; i++) {
    sum += spec[i]!;
    n++;
  }
  return n ? sum / n : 0;
}

/** 时域 RMS（响度电平） */
export function rmsOf(time: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < time.length; i++) sum += time[i]! * time[i]!;
  return time.length ? Math.sqrt(sum / time.length) : 0;
}

function median(arr: number[]): number {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export interface BeatHit {
  strength: number;
  interval: number;
}

/** onset 检测器（音乐/游戏音共用） */
export class BeatDetector {
  cfg!: SensePreset;
  private prev = 0;
  private hist: [number, number][] = [];
  private lastBeat = -1;
  private gaps: number[] = [];
  private loudSince = -1;
  private quietSince = 0;
  playing = false;
  level = 0;
  private avgE = 0;
  /** 最近一帧 flux（Tracker 的 env 用） */
  lastFlux = 0;

  constructor(sense: number | 'low' | 'mid' | 'high' = 'mid') {
    this.setSense(sense);
  }

  setSense(sense: number | 'low' | 'mid' | 'high'): void {
    if (typeof sense === 'string' && SENSE[sense]) {
      this.cfg = SENSE[sense];
      return;
    }
    const s = Number(sense);
    if (!Number.isFinite(s)) {
      this.cfg = SENSE.mid;
      return;
    }
    const h = (Math.max(1, Math.min(10, s)) - 1) / 9;
    const lerp = (a: number, b: number): number => a + (b - a) * h;
    this.cfg = { k: lerp(2.4, 0.95), floor: lerp(7, 2), rel: lerp(0.62, 0.24) };
  }

  /** 每帧喂入：t=时间(s)，energy=底鼓能量，lvl=响度 RMS。命中返回 onset。 */
  step(t: number, energy: number, lvl: number): BeatHit | null {
    this.level = 0.85 * this.level + 0.15 * lvl;
    if (this.level > LOUD_H) {
      if (this.loudSince < 0) this.loudSince = t;
      this.quietSince = -1;
      if (!this.playing && t - this.loudSince > 0.5) this.playing = true;
    } else {
      this.loudSince = -1;
      if (this.quietSince < 0) this.quietSince = t;
      if (this.playing && t - this.quietSince > 3) {
        this.playing = false;
        this.gaps = [];
      }
    }
    this.avgE = this.avgE ? 0.97 * this.avgE + 0.03 * energy : energy;
    const flux = Math.max(0, energy - this.prev);
    this.lastFlux = flux;
    this.prev = energy;
    this.hist.push([t, flux]);
    while (this.hist.length && t - this.hist[0]![0] > HIST_S) this.hist.shift();
    if (this.hist.length < 8) return null;
    let mean = 0;
    for (const [, v] of this.hist) mean += v;
    mean /= this.hist.length;
    let acc = 0;
    for (const [, v] of this.hist) acc += (v - mean) * (v - mean);
    const sd = Math.sqrt(acc / this.hist.length);
    const threshold = mean + this.cfg.k * sd;
    if (!this.playing) return null;
    if (flux < this.cfg.floor || flux <= threshold || flux < this.cfg.rel * this.avgE) return null;
    if (this.lastBeat >= 0 && t - this.lastBeat < MIN_GAP) return null;
    if (this.lastBeat >= 0) {
      const gap = t - this.lastBeat;
      if (gap >= MIN_GAP && gap <= 1.3) {
        this.gaps.push(gap);
        if (this.gaps.length > 8) this.gaps.shift();
      }
    }
    this.lastBeat = t;
    return {
      strength: Math.max(0.15, Math.min(1, (flux - mean) / (3 * sd + 1e-6))),
      interval: median(this.gaps) || 0.5,
    };
  }
}

const GRID_A = 0.01;
const GRID_S = 8;
const LAG_MIN = 0.33;
const LAG_MAX = 0.86;

export interface DueHit {
  strength: number;
  interval: number;
  bpm: number;
  locked: true;
}

/** 节拍锁定器：在 Detector 之上做 tempo 锁定 + 正拍调度（预发拍） */
export class BeatTracker {
  det: BeatDetector;
  private env: [number, number][] = [];
  private period = 0;
  private conf = 0;
  private next = 0;
  private hits: boolean[] = [];
  private lastTempo = -1;
  private cand = 0;
  private lastOnset = -1;
  private lk = false;
  private badSince = -1;
  private memPeriod = 0;
  private memAt = -99;
  private count = 0;
  private senseNum = 5;

  constructor(sense: number | 'low' | 'mid' | 'high' = 'mid') {
    this.det = new BeatDetector(sense);
    this.setSense(sense);
  }

  setSense(sense: number | 'low' | 'mid' | 'high'): void {
    this.det.setSense(sense);
    const presets: Record<string, number> = { low: 3, mid: 5, high: 8 };
    const i = typeof sense === 'string' ? (presets[sense] ?? 5) : Math.max(1, Math.min(10, Number(sense) || 5));
    this.senseNum = i;
  }

  /** 灵敏度增益：锁定态 strength 的缩放 */
  get gain(): number {
    return 0.6 + 0.08 * (this.senseNum || 5);
  }

  private get lockAt(): number {
    return 1.75 - 0.05 * (this.senseNum || 5);
  }

  get playing(): boolean {
    return this.det.playing;
  }

  get locked(): boolean {
    return !!this.lk;
  }

  /** 锁拍丢失/静音时复位（记住上个周期 15s，便于快速重锁） */
  reset(t?: number): void {
    if (this.period && t != null) {
      this.memPeriod = this.period;
      this.memAt = t;
    }
    this.period = 0;
    this.conf = 0;
    this.hits = [];
    this.cand = 0;
    this.lk = false;
    this.badSince = -1;
  }

  /** onset 包络 → 10ms 网格（去均值） */
  private grid(t: number): { g: Float32Array; t0: number } {
    const n = Math.round(GRID_S / GRID_A);
    const g = new Float32Array(n);
    const t0 = t - GRID_S;
    for (const [ts, v] of this.env) {
      const idx = Math.floor((ts - t0) / GRID_A);
      if (idx >= 0 && idx < n) g[idx]! += v;
    }
    let mean = 0;
    for (let i = 0; i < n; i++) mean += g[i]!;
    mean /= n;
    for (let i = 0; i < n; i++) g[i] = Math.max(0, g[i]! - mean);
    return { g, t0 };
  }

  /** 自相关估周期 + 谐波修正 + 高斯先验 + 抛物线细分 */
  private estimate(t: number): void {
    const { g, t0 } = this.grid(t);
    const n = g.length;
    const lo = Math.round(LAG_MIN / GRID_A);
    const hi = Math.round(LAG_MAX / GRID_A);
    const autocorr = (lag: number): number => {
      let s = 0;
      for (let i = lag; i < n; i++) s += g[i]! * g[i - lag]!;
      return s / (n - lag);
    };
    let best = 0;
    let bestLag = 0;
    let sum = 0;
    let cnt = 0;
    for (let lag = lo; lag <= hi; lag++) {
      const period = lag * GRID_A;
      const w = Math.exp(-0.5 * Math.pow(Math.log2(period / 0.5) / 0.7, 2));
      const harmonic = autocorr(2 * lag) * (2 * lag < n ? 0.5 : 0);
      const v = (autocorr(lag) + harmonic) * (0.6 + 0.4 * w);
      sum += v;
      cnt++;
      if (v > best) {
        best = v;
        bestLag = lag;
      }
    }
    if (!bestLag || sum <= 0) return;
    const ym1 = autocorr(bestLag - 1);
    const y0 = autocorr(bestLag);
    const yp1 = autocorr(bestLag + 1);
    const denom = ym1 - 2 * y0 + yp1;
    const frac = denom ? Math.max(-0.5, Math.min(0.5, (0.5 * (ym1 - yp1)) / denom)) : 0;
    const v = (bestLag + frac) * GRID_A;
    const conf = best / (sum / cnt);
    if (this.period) {
      if (Math.abs(v - this.period) / this.period < 0.08) {
        this.period = 0.85 * this.period + 0.15 * v;
        this.conf = 0.7 * this.conf + 0.3 * conf;
        this.cand = 0;
      } else if (conf > 1.6) {
        if (this.cand && Math.abs(this.cand - v) / v < 0.08) this.lock(v, conf, g, t0);
        else this.cand = v;
      }
    } else {
      const memHit = !!this.memPeriod && t - this.memAt < 15 && Math.abs(v - this.memPeriod) / this.memPeriod < 0.08;
      if (conf > this.lockAt + (memHit ? -0.2 : 0.1)) this.lock(v, conf, g, t0);
    }
  }

  /** 锁定：按最佳相位对齐出 next 拍点 */
  private lock(period: number, conf: number, g: Float32Array, t0: number): void {
    this.period = period;
    this.conf = conf;
    this.cand = 0;
    this.hits = [];
    const n = g.length;
    const step = Math.round(period / GRID_A);
    let bestSum = 0;
    let bestPhase = -1;
    for (let phase = 0; phase < step; phase++) {
      let s = 0;
      for (let i = n - 1 - phase; i >= 0; i -= step) {
        s += g[i]! + 0.5 * ((g[i - 1] ?? 0) + (g[i + 1] ?? 0));
      }
      if (s > bestSum) {
        bestSum = s;
        bestPhase = phase;
      }
    }
    const lastGrid = t0 + (n - 1 - bestPhase) * GRID_A;
    this.next = lastGrid + period;
  }

  /** 每帧推进：喂 Detector + 维护包络 + 估拍；返回本帧 onset（若有） */
  step(t: number, energy: number, lvl: number): BeatHit | null {
    const h = this.det.step(t, energy, lvl);
    this.env.push([t, this.det.lastFlux || 0]);
    while (this.env.length && t - this.env[0]![0] > GRID_S) this.env.shift();
    if (!this.det.playing) {
      if (this.period) this.reset(t);
      return h;
    }
    if (t - this.lastTempo >= 0.25 && this.env.length && t - this.env[0]![0] > 3.5) {
      this.lastTempo = t;
      this.estimate(t);
    }
    if (h) this.lastOnset = t;
    if (h && this.period) {
      const n = Math.round((t - this.next) / this.period);
      const off = t - (this.next + n * this.period);
      const onBeat = Math.abs(off) < 0.18 * this.period;
      const halfBeat = !onBeat && Math.abs(Math.abs(off) - 0.5 * this.period) < 0.15 * this.period;
      if (onBeat) this.next += 0.3 * off; // 相位微调
      if (!halfBeat || onBeat) this.hits.push(onBeat);
      if (this.hits.length > 8) this.hits.shift();
    }
    this.lk = this.judge(t);
    if (this.period) {
      while (this.next < t - 0.5 * this.period) this.next += this.period;
    }
    return h;
  }

  private judge(t: number): boolean {
    if (!this.period) return false;
    const n = this.hits.length;
    const ratio = n ? this.hits.filter(Boolean).length / n : 1;
    if (!this.lk) return this.conf >= this.lockAt && (n < 3 || ratio >= 0.5);
    if (this.conf < this.lockAt - 0.3 || (n >= 4 && ratio < 0.3)) {
      if (this.badSince < 0) this.badSince = t;
      return t - this.badSince < 2;
    }
    this.badSince = -1;
    return true;
  }

  /**
   * 锁定态的正拍调度：到达预发点返回一拍（提前 0.14–0.32s，补偿动画延迟）。
   * BPM>≈142（period<0.42s）时每 2 拍发一次。
   */
  due(t: number, latency: number): DueHit | null {
    if (!this.lk) return null;
    if (this.lastOnset < 0 || t - this.lastOnset > Math.max(5 * this.period, 2.5)) return null;
    const half = this.period < 0.42;
    const interval = half ? 2 * this.period : this.period;
    const ahead = latency + 0.3 * Math.max(0.14, Math.min(0.32, 0.5 * interval));
    if (t < this.next - ahead) return null;
    this.next += this.period;
    this.count++;
    if (half && this.count % 2) return null;
    return {
      strength: (this.count % 4 === 0 ? 1 : 0.8) * this.gain,
      interval,
      bpm: 60 / this.period,
      locked: true,
    };
  }
}
