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
import { invoke } from '@tauri-apps/api/core';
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
  /** 最近一次收到环回分片的时刻（看门狗判断环回是否真的在出数据） */
  private lastPcmAt = 0;
  private fallbackTimer: number | null = null;
  private unlistenPcm: UnlistenFn | null = null;
  private unlistenStatus: UnlistenFn | null = null;
  /** 启动代次：stop() 之后仍在 await 的启动流程据此放弃并清理，防止关掉音乐后管线还活着 */
  private gen = 0;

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
    const gen = ++this.gen;
    this.setStatus('starting');
    this.source = 'loopback';
    try {
      const u1 = await listen<{ pcm: string; sr: number }>('music-pcm', (e) => {
        this.feedLoopback(e.payload);
      });
      if (gen !== this.gen) {
        u1();
        return;
      }
      this.unlistenPcm = u1;
      const u2 = await listen<{ running: boolean }>('music-loop-status', (e) => {
        // 环回死亡（设备错误）：交由外部决定回退（PetApp 监听同事件切麦克风）
        if (!e.payload.running) this.setStatus('idle');
      });
      if (gen !== this.gen) {
        u2();
        this.teardown();
        return;
      }
      this.unlistenStatus = u2;
      this.buildAnalyser();
      if (gen !== this.gen) {
        this.teardown();
        return;
      }
      this.nextAt = 0;
      this.lastPcmAt = 0;
      this.setStatus('listening');
      this.timer = window.setInterval(() => this.poll(), POLL_MS);
      // 看门狗：Rust 端启动失败只打日志、事件也可能早于订阅。2.5s 没有 music-pcm 时
      // 先确认环回线程确实没在跑再切麦克风——系统暂时没放声音时环回可能不出包，
      // 不能因此误开麦克风（隐私）；线程在跑但没数据则继续等。
      this.fallbackTimer = window.setTimeout(() => {
        if (this.status !== 'listening' || this.source !== 'loopback' || this.lastPcmAt !== 0) {
          return;
        }
        void invoke<boolean>('music_loop_status')
          .then((running) => {
            if (!running && this.status === 'listening' && this.source === 'loopback') {
              this.stop();
              void this.start();
            }
          })
          .catch(() => {});
      }, 2500);
    } catch {
      if (gen !== this.gen) return;
      this.teardown();
      this.setStatus('error');
    }
  }

  /** 麦克风源（回退）：声学拾音外放声音 */
  async start(): Promise<void> {
    if (this.status === 'listening' || this.status === 'starting') return;
    const gen = ++this.gen;
    this.setStatus('starting');
    this.source = 'mic';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        video: false,
      });
      if (gen !== this.gen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stream = stream;
      // 先建分析器（它内部创建 ctx），再在同一 ctx 上接麦克风源；
      // 之前这里先建了一个 ctx、buildAnalyser 又替掉，跨 ctx 连接拿不到数据
      this.buildAnalyser();
      const src = this.ctx!.createMediaStreamSource(this.stream);
      src.connect(this.analyser!);
      this.setStatus('listening');
      this.timer = window.setInterval(() => this.poll(), POLL_MS);
    } catch (e) {
      if (gen !== this.gen) return;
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
    // 挂到零增益目的地：部分引擎只拉取"通向输出"的子图，纯 Analyser 悬空会拿不到数据
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.analyser.connect(mute);
    mute.connect(this.ctx.destination);
    this.freq = new Uint8Array(this.analyser.frequencyBinCount);
    this.time = new Float32Array(this.analyser.fftSize);
    // 自动启动时没有用户手势，AudioContext 可能是 suspended；先试一次（失败不影响后续手势恢复）
    void this.ctx.resume().catch(() => {});
  }

  /** 环回分片：解码 base64 → AudioBuffer 链式续排（无缝流入同一 AnalyserNode）。
   *  挂起中的 AudioContext 丢弃分片（currentTime 冻结会全部叠在同一时刻） */
  private feedLoopback(p: { pcm: string; sr: number }): void {
    // 有分片就说明 Rust 环回在工作（即使此刻 AudioContext 还挂起）
    this.lastPcmAt = performance.now();
    if (!this.ctx || !this.analyser) return;
    if (this.ctx.state !== 'running') {
      void this.ctx.resume().catch(() => {});
      return;
    }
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
    const now = this.ctx.currentTime;
    // 睡眠/卡顿后事件突发补投会把 nextAt 推到远未来：超前瞻上限就重置，
    // 否则只防落后不防超前，节拍永久滞后不收敛
    if (this.nextAt > now + 0.3) this.nextAt = now + 0.02;
    const at = Math.max(now + 0.02, this.nextAt);
    src.start(at);
    this.nextAt = at + buf.duration;
  }

  private teardown(): void {
    this.gen += 1;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    if (this.fallbackTimer !== null) window.clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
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
    this.lastPcmAt = 0;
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
    } else if (h && !this.tracker.locked) {
      // 锁拍后忽略游离 onset：军鼓/踩镲每一下都触发会让桌宠乱抖，
      // 节奏交给 due() 的正拍（含预发拍）；未锁拍时才用 onset 当临时反应
      this.onBeat?.({ strength: h.strength, interval: h.interval, locked: false });
    }
  }
}
