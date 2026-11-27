import { currentMonitor, type Window } from '@tauri-apps/api/window';
import { PhysicalPosition } from '@tauri-apps/api/dpi';
import type { PetStage } from './PetStage';
import type { PetStateMachine } from './stateMachine';
import type { PetState, WalkFreq } from './types';

const FREQ_PRESETS: Record<WalkFreq, { idle: [number, number]; stroll: number }> = {
  quiet: { idle: [40_000, 90_000], stroll: 0.1 },
  normal: { idle: [15_000, 40_000], stroll: 0.25 },
  lively: { idle: [6_000, 15_000], stroll: 0.45 },
};
const WALK_MIN_MS = 2_000;
const WALK_MAX_MS = 6_000;
const STROLL_GAP_MS = [800, 1_600] as const;
/** 被占用（抛掷/聊天/录音/休眠等）吞掉到点后的重试节拍：占用解除后 0.4–0.9s 内自动续上 */
const HOLD_RETRY_MS = [400, 900] as const;
const EDGE_CSS = 4;
const rand = (min: number, max: number): number => min + Math.random() * (max - min);

/**
 * 随机散步控制器。
 *
 * 与其他挪窗口的行为源（跟随鼠标、拖拽抛掷、松手贴地、AI 聊天、语音录音、
 * 休眠）的互斥通过 setHoldGate 注入的**查询式闸门**表达：闸门在排程、计时器
 * 到点和散步的每一帧都会重新求值——占用期间不开新散步、在走的立即停。
 * 同一时刻最多只有一个行为在写窗口位置，杜绝"两条轨迹交替 setPosition"
 * 造成的分身/闪烁。占用解除无需宿主逐处"记得解除"：到点被占用吞掉时进入
 * 短周期重试，占用消失后散步自动续上（手动置位/恢复式的旗标最容易漏降锁）。
 */
export class WanderController {
  private enabled: boolean;
  private locked: boolean;
  private freq: WalkFreq;
  private speedCss: number;
  private walking = false;
  private soon = false;
  private idleTimer: number | null = null;
  private rafId: number | null = null;
  private busy = false;
  private unwatch: () => void = () => {};
  private startX = 0;
  private y = 0;
  private dir: 1 | -1 = 1;
  private speed = 0;
  private minX = 0;
  private maxX = 0;
  private t0 = 0;
  private endAt = 0;
  private lastX = Number.NaN;
  /** 外部占用闸门（宿主注入）：true = 有更高优先级的行为正在占用窗口位置 */
  private holdGate: (() => boolean) | null = null;

  constructor(
    private machine: PetStateMachine,
    private stage: PetStage,
    private win: Window,
    opts: { enabled?: boolean; locked?: boolean; freq?: WalkFreq; speed?: number } = {},
  ) {
    this.enabled = opts.enabled ?? true;
    this.locked = opts.locked ?? false;
    this.freq = opts.freq ?? 'normal';
    this.speedCss = Math.min(200, Math.max(20, opts.speed ?? 55));
  }

  start(): void {
    this.unwatch = this.machine.onChange(this.onState);
    document.addEventListener('visibilitychange', this.onVisibility);
    if (this.machine.state === 'idle') this.schedule();
  }

  stop(): void {
    this.unwatch();
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.cancelSchedule();
    this.stopWalk();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.updateActive();
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    this.updateActive();
  }

  /** 注入占用闸门（跟随开启/抛掷飞行/聊天/录音/休眠等）。查询式：每个检查点重查 */
  setHoldGate(fn: (() => boolean) | null): void {
    this.holdGate = fn;
    this.updateActive();
  }

  setConfig(cfg: { freq?: WalkFreq; speed?: number }): void {
    if (cfg.freq) this.freq = cfg.freq;
    if (typeof cfg.speed === 'number') this.speedCss = Math.min(200, Math.max(20, cfg.speed));
    this.updateActive();
  }

  /** 外部打断：停掉在走的散步并重新排程（空闲即重排；占用期间由重试节拍续上） */
  interrupt(): void {
    this.cancelSchedule();
    this.stopWalk();
    if (this.machine.state === 'idle' && this.idleTimer === null) this.schedule();
  }

  private onState = (next: PetState): void => {
    if (next === 'walk') return;
    this.cancelSchedule();
    if (this.walking) this.stopWalk();
    if (next === 'idle') this.schedule();
  };

  private onVisibility = (): void => {
    if (document.hidden) {
      this.cancelSchedule();
      this.stopWalk();
    } else if (this.machine.state === 'idle') {
      this.schedule();
    }
  };

  private active(): boolean {
    return this.enabled && !this.locked && !document.hidden && !(this.holdGate?.() ?? false);
  }

  private updateActive(): void {
    if (!this.active()) {
      this.cancelSchedule();
      this.stopWalk();
      return;
    }
    // 已有排程就不重掷随机延迟（setConfig 等高频调用不该重置散步节奏）
    if (this.machine.state === 'idle' && this.idleTimer === null) this.schedule();
  }

  private schedule(): void {
    this.cancelSchedule();
    if (this.machine.state !== 'idle') return;
    const [min, max] = FREQ_PRESETS[this.freq].idle;
    const delay = this.soon ? rand(STROLL_GAP_MS[0], STROLL_GAP_MS[1]) : rand(min, max);
    this.soon = false;
    this.idleTimer = window.setTimeout(this.onIdleTimer, delay);
  }

  private onIdleTimer = (): void => {
    this.idleTimer = null;
    if (this.machine.state !== 'idle') return; // 状态切换路径会重新排程
    if (!this.active()) {
      // 只有"临时占用"才重试；开关类条件（关掉/锁定/隐藏）由对应 setter /
      // visibilitychange 的 updateActive 负责重启，不在这里空转
      if (!this.enabled || this.locked || document.hidden || !(this.holdGate?.() ?? false)) return;
      this.idleTimer = window.setTimeout(this.onIdleTimer, rand(HOLD_RETRY_MS[0], HOLD_RETRY_MS[1]));
      return;
    }
    void this.startWalk();
  };

  private cancelSchedule(): void {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async startWalk(): Promise<void> {
    if (!this.active() || this.machine.state !== 'idle') return;
    // 读取显示器/窗口几何的 IPC 可能失败（窗口正在销毁、系统一时拿不到显示器）：
    // 失败也要续上计时器链，否则散步静默失效，直到下次点击或状态变化才恢复
    const probe = async () => {
      const monitor = await currentMonitor();
      if (!monitor) return null;
      const sf = await this.win.scaleFactor();
      const pos = await this.win.outerPosition();
      const size = await this.win.outerSize();
      return { monitor, sf, pos, size };
    };
    let probed: Awaited<ReturnType<typeof probe>>;
    try {
      probed = await probe();
    } catch {
      this.schedule();
      return;
    }
    if (!probed) {
      this.schedule(); // 拿不到显示器也要续上计时器链，否则散步永久失效
      return;
    }
    const { monitor, sf, pos, size } = probed;
    // 三次 IPC 等待期间用户可能已点击/拖拽/开始抛掷：放弃本次并重新排程，
    // 别让计时器链断掉（walk 会覆盖 click 的反应动作，更不能和抛掷抢位置）
    if (!this.active() || this.machine.state !== 'idle') {
      this.schedule();
      return;
    }
    const area = monitor.workArea;
    this.minX = area.position.x + Math.round(EDGE_CSS * sf);
    this.maxX = area.position.x + area.size.width - size.width - Math.round(EDGE_CSS * sf);
    if (this.maxX <= this.minX) {
      this.schedule(); // 大缩放+小屏：窗口比工作区还宽，本轮走不了但计时器链不能断
      return;
    }
    this.startX = pos.x;
    this.y = pos.y;
    this.dir = Math.random() < 0.5 ? -1 : 1;
    if (this.startX <= this.minX) this.dir = 1;
    if (this.startX >= this.maxX) this.dir = -1;
    this.speed = this.speedCss * sf;
    this.t0 = performance.now();
    this.endAt = this.t0 + rand(WALK_MIN_MS, WALK_MAX_MS);
    this.lastX = Number.NaN;
    this.walking = true;
    this.stage.setFacing(this.dir);
    this.machine.set('walk');
    this.rafId = requestAnimationFrame(this.frame);
  }

  private frame = (ts: number): void => {
    this.rafId = null;
    if (!this.walking) return;
    // 占用/禁用可能在步进中途成立（IPC 窗口竞态、宿主热切开关）：
    // 当帧立即停，绝不和抛掷/落地/跟随抢写窗口位置
    if (!this.active()) {
      this.stopWalk();
      return;
    }
    let x = this.startX + ((ts - this.t0) / 1000) * this.speed * this.dir;
    if (x <= this.minX) {
      x = this.minX;
      this.finishWalk();
    } else if (x >= this.maxX) {
      x = this.maxX;
      this.finishWalk();
    } else if (ts >= this.endAt) {
      this.finishWalk();
    }
    const rx = Math.round(x);
    if (rx !== this.lastX && !this.busy) {
      this.lastX = rx;
      this.busy = true;
      // setPosition 可能被拒（窗口销毁中）：吞掉 rejection，别让每一步都抛一个未捕获的 Promise
      void this.win.setPosition(new PhysicalPosition(rx, this.y))
        .catch(() => {})
        .finally(() => {
          this.busy = false;
        });
    }
    if (this.walking && this.rafId === null) this.rafId = requestAnimationFrame(this.frame);
  };

  private finishWalk(): void {
    if (!this.walking) return;
    this.soon = Math.random() < FREQ_PRESETS[this.freq].stroll;
    this.stopWalk();
  }

  private stopWalk(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    if (!this.walking) return;
    this.walking = false;
    this.machine.set('idle');
  }
}
