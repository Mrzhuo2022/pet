/**
 * 音乐节拍监听器：两种声源，同一分析管线（AnalyserNode FFT 2048、平滑 0）
 * → beat.ts Tracker（onset + tempo 锁定）→ onBeat 回调。
 * - loopback（首选）：Rust WASAPI 环回抓系统输出流（music-pcm 事件，Int16 16k 单声道
 *   base64 分片）→ AudioBuffer 链式排队进 AnalyserNode——字节尺度与麦克风路径完全
 *   一致，beat.ts 阈值零重调；Wallpaper Engine 式「听见系统在放什么」。
 * - mic（回退）：getUserMedia 麦克风声学拾音（环回不可用/死亡时自动切换）。
 * 每帧喂入契约与 BUG Clicker listen.js 一致：
 * 能量 = getByteFrequencyData（0–255 字节级）的底鼓频段均值；电平 = getFloatTimeDomainData 的 RMS。
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { lowEnergy, rmsOf, BeatTracker } from './beat';

export type MusicStatus = 'idle' | 'starting' | 'listening' | 'denied' | 'error';
type MusicSource = 'loopback' | 'mic';

const FFT = 2048;
const POLL_MS = 30;

export interface BeatReaction {
  strength: number;
  interval: number;
  /** true = tempo 锁定后的正拍（预发拍），false = 独立 onset */
  locked: boolean;
}

export class MusicListener {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private freq: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  private time: Float32Array<ArrayBuffer> = new Float32Array(0);
  private tracker: BeatTracker;
  private sense = 5;
  private timer: number | null = null;
  private status: MusicStatus = 'idle';
  private source: MusicSource = 'mic';
  /** 环回分片的连续排播时刻（bufferSource 链：上一片结束时刻续排下一片） */
  private nextAt = 0;
  private unlistenPcm: UnlistenFn | null = null;
  private unlistenStatus: UnlistenFn | null = null;

  /** 节拍回调（桌宠反应入口） */
  onBeat: ((h: BeatReaction) => void) | null = null;
  onStatus: ((s: MusicStatus) => void) | null = null;

  constructor(sense = 5) {
    this.sense = sense;
    this.tracker = new BeatTracker(sense);
  }

  get state(): MusicStatus {
    return this.status;
  }

  get isLoopback(): boolean {
    return this.source === 'loopback';
  }

  setSense(v: number): void {
    this.sense = Math.max(1, Math.min(10, Math.round(v)));
    this.tracker.setSense(this.sense);
  }

  /** 环回源：订阅 music-pcm（Rust WASAPI loopback）。调用方应先确保 Rust 端在跑 */
  async startLoopback(): Promise<void> {
    if (this.status === 'listening' || this.status === 'starting') return;
    this.setStatus('starting');
    this.source = 'loopback';
    try {
      this.unlistenPcm = await listen<{ pcm: string; sr: number }>('music-pcm', (e) => {
        this.feedLoopback(e.payload);
      });
      this.unlistenStatus = await listen<{ running: boolean }>('music-loop-status', (e) => {
        // 环回死亡（设备错误）：交由外部决定回退（PetApp 监听同事件切麦克风）
        if (!e.payload.running) this.setStatus('idle');
      });
      this.buildAnalyser();
      this.nextAt = 0;
      this.setStatus('listening');
      this.timer = window.setInterval(() => this.poll(), POLL_MS);
    } catch {
      this.teardown();
      this.setStatus('error');
    }
  }

  /** 麦克风源（回退）：声学拾音外放声音 */
  async start(): Promise<void> {
    if (this.status === 'listening' || this.status === 'starting') return;
    this.setStatus('starting');
    this.source = 'mic';
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        video: false,
      });
      this.ctx = new AudioContext();
      const src = this.ctx.createMediaStreamSource(this.stream);
      this.buildAnalyser();
      src.connect(this.analyser!);
      this.setStatus('listening');
      this.timer = window.setInterval(() => this.poll(), POLL_MS);
    } catch (e) {
      this.teardown();
      this.setStatus(/NotAllowedError|Permission/i.test(String(e)) ? 'denied' : 'error');
    }
  }

  stop(): void {
    this.teardown();
    this.setStatus('idle');
  }

  /** AudioContext 被自动播放策略挂起时补一次恢复（用户手势后调用） */
  resume(): void {
    if (this.ctx?.state === 'suspended') void this.ctx.resume().catch(() => {});
  }

  private buildAnalyser(): void {
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = FFT;
    this.analyser.smoothingTimeConstant = 0;
    this.freq = new Uint8Array(this.analyser.frequencyBinCount);
    this.time = new Float32Array(this.analyser.fftSize);
  }

  /** 环回分片：解码 base64 → AudioBuffer 链式续排（无缝流入同一 AnalyserNode）。
   *  挂起中的 AudioContext 丢弃分片（currentTime 冻结会全部叠在同一时刻） */
  private feedLoopback(p: { pcm: string; sr: number }): void {
    if (!this.ctx || !this.analyser || this.ctx.state !== 'running') return;
    const bin = atob(p.pcm);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const pcm = new Int16Array(bytes.buffer); // LE 平台：低前高后即 Int16，含符号
    const n = pcm.length;
    const buf = this.ctx.createBuffer(1, n, p.sr);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) {
      ch[i] = pcm[i]! / 32768;
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser);
    const at = Math.max(this.ctx.currentTime + 0.02, this.nextAt);
    src.start(at);
    this.nextAt = at + buf.duration;
  }

  private teardown(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    this.unlistenPcm?.();
    this.unlistenPcm = null;
    this.unlistenStatus?.();
    this.unlistenStatus = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.analyser = null;
    this.nextAt = 0;
    this.tracker = new BeatTracker(this.sense);
  }

  private setStatus(s: MusicStatus): void {
    this.status = s;
    this.onStatus?.(s);
  }

  private poll(): void {
    if (!this.analyser || !this.ctx) return;
    this.analyser.getByteFrequencyData(this.freq);
    this.analyser.getFloatTimeDomainData(this.time);
    const freqPerBin = this.ctx.sampleRate / FFT;
    const t = performance.now() / 1000;
    const h = this.tracker.step(t, lowEnergy(this.freq, freqPerBin), rmsOf(this.time));
    const due = this.tracker.due(t, 0.08);
    if (due) {
      this.onBeat?.({ strength: due.strength, interval: due.interval, locked: true });
    } else if (h) {
      this.onBeat?.({ strength: h.strength, interval: h.interval, locked: false });
    }
  }
}
