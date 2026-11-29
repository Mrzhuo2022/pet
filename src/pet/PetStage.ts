import * as PIXI from './pixiRenderer';
import { Live2DEngine } from './engines/live2d';
import { SpriteEngine } from './engines/sprite';
import type { BeatPart, MotionPlayOpts, PetEngine } from './engines/types';
import { fetchManifest, type PackEntry, type PetpackAnimation, type PetpackManifest } from './petpack';
import { HeadPartsController } from './headParts';
import type { MotionFeedback } from './motionText';
import type { SemanticAction } from './types';

/** 帧率策略：交互 60 / 动作播放中 30 / Live2D 待机 20 / 精灵待机 12 / 深度待机 10 */
const FPS_ACTIVE = 60;
const FPS_ANIMATING = 30;
const FPS_IDLE_LIVE2D = 20;
const FPS_IDLE_SPRITE = 12;
const FPS_DEEP = 10;
const DEEP_IDLE_MS = 120_000;

/** alpha 命中检测的离屏渲染降采样倍率（1/4 分辨率，2px 精度，读回开销可忽略） */
const ALPHA_SCALE = 4;
/** alpha 缓存刷新间隔：动作播放期轮廓变化快，用短间隔；静止期呼吸只微动轮廓，长间隔即可；
 *  深度待机再降一档（角色基本不动，锚点数据也几乎不变） */
const ALPHA_REFRESH_ACTIVE_MS = 400;
const ALPHA_REFRESH_IDLE_MS = 2400;
const ALPHA_REFRESH_DEEP_MS = 5000;
/** play() 后认为动作在播的窗口（覆盖典型 2–8s 的动作+语音） */
const MOTION_ALPHA_MS = 8_000;
const ALPHA_THRESHOLD = 32;
/** 内容区与窗口边缘的透明余量（CSS 像素）：布局内缩，任何动画帧不被裁切 */
export const PAD_X = 16;
export const PAD_BOTTOM = 16;
/** 自然尺寸的参考窗口（scale=1 的基准） */
const REF_W = 360;
const REF_H = 480;

/**
 * 桌宠舞台：Pixi 应用 + 引擎适配层编排 + 帧率治理 + 逐像素命中缓存。
 * 不关心具体渲染引擎（Live2D / 精灵图），通过 loadPack 切换皮肤包。
 */
export class PetStage {
  private app!: PIXI.Application;
  private engine?: PetEngine;
  /** 头顶部件等覆盖层（引擎之上；loadPack 换引擎后需重新置顶） */
  private fxLayer?: PIXI.Container;
  /** 头顶部件（manifest.headParts；loadPack 时重建） */
  private headParts: HeadPartsController | null = null;
  private headPartsTick: (() => void) | null = null;
  private packId = '';
  /** 加载代次：pet-changed / petpack-changed 可并发触发 loadPack，
   *  每个 await 后校验代次，过期结果销毁引擎/部件并放弃，避免慢加载覆盖新选择 */
  private loadGen = 0;
  /** 当前皮肤包上下文（ baseUrl + 清单），供交互反馈（音效/文本）读取 */
  private packCtx: { baseUrl: string; manifest: PetpackManifest } | null = null;
  private alphaRt?: PIXI.RenderTexture;
  private alphaCache: Uint8Array | null = null;
  private alphaW = 0;
  private alphaH = 0;
  private alphaTimer: number | null = null;
  private governTimer: number | null = null;
  private lastActivity = performance.now();
  private pointerInside = false;
  /** 动作/走动中：不低于 FPS_ANIMATING，避免持给走动/播动作时掉到待机帧率 */
  private animating = false;
  /** play() 后的动作窗口：alpha 缓存期间用短间隔刷新 */
  private motionUntil = 0;
  private destroyed = false;
  private resizeObserver?: ResizeObserver;
  private facing: 1 | -1 = 1;
  private paused = false;
  /** 休眠中（行为层置位）：眼神跟随暂停 */
  sleeping = false;
  /** 视角跟随开关（行为层同步设置）：关闭时眼神不跟随鼠标 */
  gazeEnabled = true;
  /** 当前皮肤待机帧率：Live2D 30 / 精灵 12 */
  private idleFps = FPS_IDLE_LIVE2D;
  /** 拖拽中：跳过 alpha 刷新（此时命中状态已知，省掉离屏渲染开销） */
  dragging = false;
  /** 快速移动期间（抛掷飞行）抑制命中穿透切换：状态高频翻转，
   * 每次 WS_EX_TRANSPARENT 切换都会让分层窗口闪一下；落地后由轮询自行纠正 */
  suppressHitToggle = false;
  /**
   * 皮肤自然尺寸：scale=1 时内容的显示尺寸（参考窗口下测量）。
   * 由 loadPack 测量一次；缩放设置以它为基准（绝对语义，无反馈环）。
   */
  natural: { w: number; h: number } = { w: REF_W, h: REF_H };
  /** 口型驱动模式：off 关 / pulse 打字节拍衰减（假同步）/ direct 外部直设（TTS 频谱） */
  private mouthMode: 'off' | 'pulse' | 'direct' = 'off';
  private mouthValue = 0;
  /** 上次下发给引擎的口型值（避免每帧无谓调用） */
  private mouthSent = -1;
  // ---------- 覆盖层位移（呼吸微动 + 轻点弹簧，都在 engine.root.y 上叠加） ----------
  private nodOff = 0;
  private nodVel = 0;
  private overlayAdded = false;
  /** 呼吸感（sprite 皮肤）：amp px / periodMs ms 的缓慢上下余弦微动；0 = 关 */
  private breathAmp = 0;
  private breathPeriodMs = 3400;
  private breathT0 = performance.now() * 0.37; // 随机相位起点，避免多宠同频

  /** 设置呼吸微动（manifest.breathe，仅 sprite 引擎调用；amp 0 = 关）。
   *  无论开关都保持 overlay tick 存活：头层动效（呼吸转移/视线跟随）也由它驱动 */
  setBreathe(amp: number, periodMs: number): void {
    this.breathAmp = Math.max(0, Math.min(20, amp));
    this.breathPeriodMs = Math.max(1200, Math.min(8000, periodMs));
    this.ensureOverlayTick();
  }

  private ensureOverlayTick(): void {
    if (!this.overlayAdded && this.app) {
      this.app.ticker.add(this.overlayTick);
      this.overlayAdded = true;
    }
  }

  /**
   * 轻点一下：内容整体向下压再弹簧回弹（带轻微过冲）。
   * 与引擎无关（改的是 engine.root 的 y），打字/节拍感知共用；
   * 连按累积速度，快速连打呈现连续点头节奏。
   */
  nudge(strength = 1): void {
    if (!this.engine || this.sleeping || this.paused) return;
    this.nodVel += 95 * Math.min(2, Math.max(0.2, strength));
    this.ensureOverlayTick();
  }

  /**
   * 节拍律动：按部位驱动头（Live2D 头部参数 / sprite 头层）或身体（挤压/身体角度），
   * 返回 false = 该部位没有能力，调用方换部位或用很轻的整体位移兜底。
   */
  beatNod(strength = 1, part: BeatPart = 'auto'): boolean {
    if (this.sleeping || this.paused) return false;
    return this.engine?.beatNod?.(strength, part) ?? false;
  }

  /** 呼吸 + 轻点合成位移：root.y = 呼吸正弦 + 弹簧偏移（refit 重置后下一帧自动恢复） */
  private overlayTick = (): void => {
    const now = performance.now();
    let y = 0;
    if (this.breathAmp > 0) {
      const ph = ((now - this.breathT0) % this.breathPeriodMs) / this.breathPeriodMs;
      y -= this.breathAmp * (0.5 - 0.5 * Math.cos(ph * Math.PI * 2)); // 0 → -amp → 0
    }
    if (this.nodOff !== 0 || this.nodVel !== 0) {
      // 欠阻尼弹簧：压下去 → 回弹过冲一点 → 归位
      const dt = Math.min(this.app.ticker.deltaTime, 3) / 60;
      const k = 260;
      const c = 16;
      this.nodVel += (-k * this.nodOff - c * this.nodVel) * dt;
      this.nodOff += this.nodVel * dt;
      if (Math.abs(this.nodOff) < 0.3 && Math.abs(this.nodVel) < 3) {
        this.nodOff = 0;
        this.nodVel = 0;
      }
      y += this.nodOff;
    }
    this.engine?.tickHeadMotion?.(now);
    if (this.engine) this.engine.root.position.y = y;
  };

  get ready(): boolean {
    return !!this.engine;
  }

  get suspended(): boolean {
    return this.paused;
  }

  get currentPackId(): string {
    return this.packId;
  }

  get packContext(): { baseUrl: string; manifest: PetpackManifest } | null {
    return this.packCtx;
  }

  /** 指针当前是否悬停在桌宠上（待机闲聊等行为避让用） */
  get hovered(): boolean {
    return this.pointerInside;
  }

  /** 深度待机：长时间无交互、无动画（休眠判断用；交互/hover/动作播放都会刷新计时） */
  get deepIdle(): boolean {
    return (
      !this.pointerInside &&
      !this.animating &&
      performance.now() - this.lastActivity > DEEP_IDLE_MS
    );
  }

  async init(container: HTMLElement): Promise<void> {
    this.app = new PIXI.Application({
      resizeTo: container,
      backgroundAlpha: 0,
      // MSAA 对 Live2D 网格渲染收益微小，却是透明窗口里最贵的 GPU 开销之一
      antialias: false,
      powerPreference: 'high-performance',
      autoStart: false,
      sharedTicker: true,
      // 按 DPI 渲染（否则画面被浏览器拉伸发虚，命中坐标也随之偏移）
      resolution: Math.min(window.devicePixelRatio || 1, 3),
      autoDensity: true,
    });
    this.app.ticker.start();
    container.appendChild(this.app.view as HTMLCanvasElement);
    // 口型每帧衰减/下发（挂渲染 ticker，暂停时随之冻结）
    this.app.ticker.add(this.mouthTick);

    // 低频刷新 alpha 缓存，供点击穿透做逐像素命中（间隔随动作状态动态调整）
    this.scheduleAlpha();
    // 每秒评估一次深待机降档
    this.governTimer = window.setInterval(() => this.governFrameRate(), 1_000);
    // 容器尺寸变化（缩放设置/窗口调整）时重新贴合布局
    this.resizeObserver = new ResizeObserver(() => {
      // 跨 DPI 显示器拖动后 devicePixelRatio 变化：同步渲染分辨率并按新 DPR 重建背板。
      // resolution setter 只改系数不改背板尺寸，不重建画布会被拉伸发虚
      const r = this.app.renderer;
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      if (r.resolution !== dpr) {
        const w = container.clientWidth || r.width;
        const h = container.clientHeight || r.height;
        r.resolution = dpr;
        r.resize(w, h);
      }
      this.refit();
    });
    this.resizeObserver.observe(container);
  }

  /** 加载/切换皮肤包（先加载新引擎成功后再销毁旧的；代次守卫丢弃过期加载） */
  async loadPack(pack: PackEntry): Promise<void> {
    const gen = ++this.loadGen;
    const stale = (): boolean => this.destroyed || gen !== this.loadGen;
    const manifest = await fetchManifest(pack.baseUrl);
    if (stale()) return;
    const engine: PetEngine =
      manifest.engine === 'live2d' ? new Live2DEngine() : new SpriteEngine();
    try {
      await engine.load(pack.baseUrl, manifest);
    } catch (e) {
      engine.destroy(); // 加载失败也释放已加载资源（Assets URL 等），再抛给降级换肤
      throw e;
    }
    if (stale()) {
      engine.destroy();
      return;
    }
    const old = this.engine;
    this.engine = engine;
    this.packId = pack.id;
    this.mouthSent = -1; // 新引擎：口型值重新下发（含 off 态归零）
    this.packCtx = { baseUrl: pack.baseUrl, manifest };
    engine.setFacing(this.facing); // 换肤保持朝向
    this.currentKeyReset(engine);
    this.idleFps = manifest.engine === 'sprite' ? FPS_IDLE_SPRITE : FPS_IDLE_LIVE2D;
    this.app.stage.addChild(engine.root);
    if (this.fxLayer) this.app.stage.addChild(this.fxLayer); // 覆盖层保持置顶
    old?.destroy();
    // 头顶部件：换肤重建（失败静默——部件是装饰，不拖垮本体）
    this.unloadHeadParts();
    if (manifest.headParts?.length) {
      const ctrl = new HeadPartsController(
        () => this.fxSurface,
        () => this.layoutBox(),
      );
      try {
        await ctrl.load(pack.baseUrl, manifest.headParts);
      } catch {
        ctrl.destroy();
      }
      // ctrl.load 在途时新代次可能已完成 swap：过期部件必须销毁并放弃，
      // 否则幽灵部件挂上 ticker（unloadHeadParts 只销毁已赋值的 this.headParts，
      // 此刻它还是 null，ctrlA 随后赋值就永不销毁 → 双回调）
      if (stale()) {
        ctrl.destroy();
        return;
      }
      if (ctrl.alive) {
        this.headParts = ctrl;
        this.headPartsTick = ctrl.tick;
        this.app.ticker.add(this.headPartsTick);
      }
    }
    // 呼吸微动：sprite 皮肤由 manifest.breathe 驱动，一律走整体微动（头层跟随整体）。
    // 不再把头层单独上下移动——头层是裁切图，上移会露出身体层的下巴/脖子（双层下巴）；
    // 头层只在用户显式选择节拍「只动头」时才用。
    if (manifest.engine === 'sprite') {
      engine.setHeadMotion?.(null);
      this.setBreathe(manifest.breathe?.amp ?? 0, manifest.breathe?.periodMs ?? 3400);
    } else {
      this.setBreathe(0, 3400);
    }
    // 自然尺寸：引擎几何确定性计算（scale=1 基准），不依赖渲染时序
    this.natural = engine.naturalSize(REF_W, REF_H);
    this.refit();
    this.play('idle');
    this.governFrameRate();
    // 加载过程中（引擎 autoUpdate / AnimatedSprite.play / 头部件挂回调）往 ticker 上 add
    // 会把已停的 ticker 重新拉起：移出屏幕处于暂停态时换肤，离屏窗口不该恢复渲染
    if (this.paused) this.app.ticker.stop();
  }

  /** 引擎切换后清空循环动画去重状态（各引擎内部维护，此处无需处理） */
  private currentKeyReset(_engine: PetEngine): void {
    // 预留：如果以后去重逻辑上移到舞台层
  }

  layout(): void {
    if (!this.app || !this.engine) return;
    const w = this.app.renderer.width / this.app.renderer.resolution;
    const h = this.app.renderer.height / this.app.renderer.resolution;
    this.engine.layout(w, h);
  }

  /**
   * 布局：内容区域内缩 PAD 后铺满（余量成为布局的一部分，
   * 任何动画帧不被窗口边缘裁切）。
   * 注意：这里绝不请求窗口尺寸——窗口大小的唯一所有者是缩放设置，
   * 否则会形成 refit ↔ 窗口尺寸的正反馈循环（滑杆失效的根因）。
   */
  refit(): void {
    if (!this.app || !this.engine) return;
    const w = this.app.renderer.width / this.app.renderer.resolution;
    const h = this.app.renderer.height / this.app.renderer.resolution;
    this.engine.root.position.set(PAD_X, 0);
    this.engine.layout(w - PAD_X * 2, h - PAD_BOTTOM);
    this.refreshAlpha();
  }

  /** 播放语义动作，转发给当前引擎；返回实际播放的动作反馈（台词/语音联动用） */
  play(action: SemanticAction, opts?: MotionPlayOpts): MotionFeedback | undefined {
    // 动作播放期：轮廓变化快 → alpha 缓存切短间隔；动画本身也计为活动
    this.motionUntil = performance.now() + MOTION_ALPHA_MS;
    // 入睡动作自身不计活动：否则两秒后的下一拍 deepIdle 变回 false，刚睡着就被唤醒
    if (!this.sleeping) this.lastActivity = performance.now();
    this.governFrameRate();
    return this.engine?.play(action, opts);
  }

  /** 播放一条显式绑定（命中区域反应/时段问候用）；引擎不支持时返回 undefined */
  playBinding(
    binding: PetpackAnimation,
    action?: SemanticAction,
    opts?: MotionPlayOpts,
  ): MotionFeedback | undefined {
    this.motionUntil = performance.now() + MOTION_ALPHA_MS;
    this.lastActivity = performance.now();
    this.governFrameRate();
    return this.engine?.playBinding?.(binding, action, opts);
  }

  /** 主表是否正在播单次（非循环）动作：回 idle 时行为层据此不立刻重播截断它 */
  playingOneShot(): boolean {
    return this.engine?.playingOneShot?.() ?? false;
  }

  // ---------- 覆盖层（摸摸粒子等） ----------

  /** 头顶部件等覆盖层容器（引擎之上，窗口内 CSS 坐标系）；首次访问时创建并置顶 */
  get fxSurface(): PIXI.Container {
    if (!this.fxLayer) {
      this.fxLayer = new PIXI.Container();
      this.app.stage.addChild(this.fxLayer);
    }
    return this.fxLayer;
  }

  /** 主帧布局区（窗口 CSS 坐标）：内容经 fitScale 恰好铺满，头顶部件挂点的稳定参照 */
  layoutBox(): { x: number; y: number; w: number; h: number } {
    const res = this.app.renderer.resolution;
    return {
      x: PAD_X,
      y: 0,
      w: Math.max(1, this.app.renderer.width / res - PAD_X * 2),
      h: Math.max(1, this.app.renderer.height / res - PAD_BOTTOM),
    };
  }

  /** 点击反馈：头顶部件压扁一下（无部件时静默） */
  headPartsPress(): void {
    this.headParts?.press();
  }

  private unloadHeadParts(): void {
    if (this.headPartsTick) this.app.ticker.remove(this.headPartsTick);
    this.headPartsTick = null;
    this.headParts?.destroy();
    this.headParts = null;
  }

  /** 命中区域检测（窗口内 CSS 坐标）：返回命中的 HitArea 区域名（仅 Live2D） */
  hitAreasAt(x: number, y: number): string[] {
    return this.engine?.hitAreas?.(x, y) ?? [];
  }

  /**
   * 切换服装：index 0 = 模型默认，i = manifest.outfits[i-1]。
   * 皮肤包未配置 outfits 或索引越界时回默认装。
   */
  setOutfit(index: number): void {
    const list = this.packContext?.manifest.outfits;
    const outfit = index > 0 && list ? list[index - 1] : undefined;
    this.engine?.setOutfit?.(outfit ?? null);
  }

  /** 行为层告知非闲置状态（走动/拖拽等）：帧率不低于 FPS_ANIMATING */
  setAnimating(on: boolean): void {
    if (this.animating === on) return;
    this.animating = on;
    this.governFrameRate();
  }

  /**
   * 朝向翻转（1 朝右 / -1 朝左），换肤后保持。
   * 翻转以布局中轴为镜面：画布内容不居中的皮肤（画布带偏侧透明边距/尾巴道具）
   * 会在翻转瞬间横跳 2×偏移量。步行起步的翻转 + 移动中的旧呈现帧叠在一起，
   * 看起来就是"角色朝左右各走了一个分身"。翻转前用 alpha 轮廓量出可见中心，
   * 翻转后把 root 平移回原中心——代数上严格保持"测量中心"不变（对轮廓缓存
   * 轻微陈旧也自校正），居中皮肤补偿量≈0 天然无感。
   */
  setFacing(dir: 1 | -1): void {
    const engine = this.engine;
    if (!engine || dir === this.facing) {
      this.facing = dir;
      return;
    }
    const L = this.visibleLeft();
    const R = this.visibleRight();
    if (L != null && R != null && this.app) {
      const layoutW = Math.max(
        1,
        this.app.renderer.width / this.app.renderer.resolution - PAD_X * 2,
      );
      // 镜面轴（窗口 CSS 坐标）= root 偏移 + 布局区中点；补偿 = 2×(可见中心 − 轴)
      const axis = engine.root.position.x + layoutW / 2;
      engine.root.position.x += 2 * ((L + R) / 2 - axis);
    }
    this.facing = dir;
    engine.setFacing(dir);
    // 命中轮廓立刻跟上翻转后的新姿态（走动中 400ms 节拍太慢）
    this.refreshAlpha();
  }

  /** 眼神跟随（窗口内 CSS 坐标），引擎不支持时忽略；休眠中不跟 */
  focus(x: number, y: number): void {
    if (this.sleeping) return;
    this.engine?.focus?.(x, y);
  }

  /** 眼神回正到默认朝向（光标静止超时后调用，避免一直保持盯着某处的姿态） */
  focusCenter(): void {
    if (this.sleeping) return;
    this.engine?.focusCenter?.();
  }

  /** 复位表情到默认（悬停表情离开时用） */
  resetExpression(): void {
    this.engine?.resetExpression?.();
  }

  // ---------- 口型驱动（LLM 说话联动） ----------

  /** 打字节拍脉冲（假同步）：置峰值后由渲染 ticker 指数衰减；同拍取较大值 */
  mouthPulse(strength = 0.85): void {
    this.mouthMode = 'pulse';
    this.mouthValue = Math.max(this.mouthValue, Math.max(0, Math.min(1, strength)));
  }

  /** 直接设定开合（TTS 频谱真同步）：不衰减，离开时必须 mouthOff() */
  setMouthOpen(v: number): void {
    this.mouthMode = 'direct';
    this.mouthValue = Math.max(0, Math.min(1, v));
  }

  /** 停止说话：口型归零（聊天结束/出错时调用） */
  mouthOff(): void {
    this.mouthMode = 'off';
    this.mouthValue = 0;
  }

  private mouthTick = (): void => {
    if (this.mouthMode === 'off') {
      if (this.mouthSent !== 0) {
        this.engine?.setMouthOpen?.(0);
        this.mouthSent = 0;
      }
      return;
    }
    if (this.mouthMode === 'pulse') {
      // deltaTime 以 60fps 为 1：换算秒；0.26s 衰减到 1/10（自然闭嘴节奏）
      const dt = this.app.ticker.deltaTime / 60;
      this.mouthValue *= Math.pow(0.1, dt / 0.26);
      if (this.mouthValue < 0.03) this.mouthValue = 0;
    }
    if (Math.abs(this.mouthValue - this.mouthSent) > 0.012) {
      this.engine?.setMouthOpen?.(this.mouthValue);
      this.mouthSent = this.mouthValue;
    }
  };

  /**
   * 记录交互活动；hover 表示指针当前是否悬停在桌宠上。
   * 只有真实交互/悬停才刷新 lastActivity，否则深度待机永远不会触发。
   */
  noteActivity(hover = false): void {
    const wasInside = this.pointerInside;
    if (hover) this.lastActivity = performance.now();
    this.pointerInside = hover;
    // 悬停进入瞬间立刻刷新轮廓：深度待机期 alpha 缓存可能已 5s 陈旧，
    // 不补的话点击边界在悬停头几秒不准（之后由短间隔刷新自然接管）
    if (hover && !wasInside) this.refreshAlpha();
    this.governFrameRate();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!this.app) return;
    if (paused) this.app.ticker.stop();
    else {
      this.app.ticker.start();
      this.refreshAlpha();
    }
  }

  /** 帧率治理：悬停 60 / 动作与走动 30 / 待机（Live2D 30、精灵 12）/ 深度待机 10 */
  governFrameRate(): void {
    if (this.paused) return;
    const idleMs = performance.now() - this.lastActivity;
    const fps = this.pointerInside
      ? FPS_ACTIVE
      : this.animating || performance.now() < this.motionUntil
        ? FPS_ANIMATING
        : idleMs > DEEP_IDLE_MS
          ? FPS_DEEP
          : this.idleFps;
    const ticker = this.app?.ticker;
    if (ticker && ticker.maxFPS !== fps) ticker.maxFPS = fps;
  }

  /** 逐像素命中检测：读取低分辨率 alpha 缓存（1 alpha 像素 = ALPHA_SCALE CSS 像素）。
   * threshold 可调：调用方做施密特触发（进入阈值高、退出阈值低），
   * 避免光标停在轮廓边缘时待机动画的 alpha 噪声反复切换穿透状态 */
  hitTest(cssX: number, cssY: number, threshold: number = ALPHA_THRESHOLD): boolean {
    if (!this.alphaCache) return false;
    const x = Math.floor(cssX / ALPHA_SCALE);
    const y = Math.floor(cssY / ALPHA_SCALE);
    if (x < 0 || y < 0 || x >= this.alphaW || y >= this.alphaH) return false;
    return this.alphaCache[(y * this.alphaW + x) * 4 + 3] > threshold;
  }

  /**
   * 角色可见内容的最高点（窗口内 CSS 像素），供气泡窗贴着头顶定位。
   * 无缓存或全空时返回 null。
   */
  visibleTop(): number | null {
    if (!this.alphaCache) return null;
    for (let y = 0; y < this.alphaH; y++) {
      const row = y * this.alphaW * 4 + 3;
      for (let x = 0; x < this.alphaW; x++) {
        if (this.alphaCache[row + x * 4] > ALPHA_THRESHOLD) {
          return y * ALPHA_SCALE;
        }
      }
    }
    return null;
  }

  /**
   * 角色可见内容的最低点（窗口内 CSS 像素），任务栏模式贴地用：
   * 脚底（而非模型画布自带的脚下留白/固定内边距）踩在任务栏上沿。
   * 返回值偏保守（向上取整到 alpha 粒度）：贴地宁可靠进任务栏 1–4px 也不悬空。
   * 无缓存或全空时返回 null。
   */
  visibleBottom(): number | null {
    if (!this.alphaCache) return null;
    for (let y = this.alphaH - 1; y >= 0; y--) {
      const row = y * this.alphaW * 4 + 3;
      for (let x = 0; x < this.alphaW; x++) {
        if (this.alphaCache[row + x * 4] > ALPHA_THRESHOLD) {
          return (y + 1) * ALPHA_SCALE;
        }
      }
    }
    return null;
  }

  /**
   * 角色可见内容的最左/最右点（窗口内 CSS 像素），对话钮贴身定位用：
   * Live2D 模型画布常带透明边距，按窗口边缘锚定会离角色一大截。
   * 无缓存或全空时返回 null。
   */
  visibleLeft(): number | null {
    if (!this.alphaCache) return null;
    for (let x = 0; x < this.alphaW; x++) {
      for (let y = 0; y < this.alphaH; y++) {
        if (this.alphaCache[(y * this.alphaW + x) * 4 + 3] > ALPHA_THRESHOLD) {
          return x * ALPHA_SCALE;
        }
      }
    }
    return null;
  }

  visibleRight(): number | null {
    if (!this.alphaCache) return null;
    for (let x = this.alphaW - 1; x >= 0; x--) {
      for (let y = 0; y < this.alphaH; y++) {
        if (this.alphaCache[(y * this.alphaW + x) * 4 + 3] > ALPHA_THRESHOLD) {
          return (x + 1) * ALPHA_SCALE;
        }
      }
    }
    return null;
  }

  /**
   * 自适应调度的 alpha 刷新：动作播放期每 400ms，静止期每 1200ms。
   * 每次刷新都要把整个舞台重渲染到离屏 RT（Live2D 是全置 draw call），
   * 固定短间隔会在静止期造成周期性卡顿，固定长间隔又跟不住动作轮廓。
   */
  private scheduleAlpha(): void {
    if (this.destroyed) return;
    // 动作播放中或走动/跟随移动中：轮廓变化快，用短间隔；深度待机最长；静止期中间档
    const active = performance.now() < this.motionUntil || this.animating;
    const delay = active
      ? ALPHA_REFRESH_ACTIVE_MS
      : this.deepIdle
        ? ALPHA_REFRESH_DEEP_MS
        : ALPHA_REFRESH_IDLE_MS;
    this.alphaTimer = window.setTimeout(() => {
      this.refreshAlpha();
      this.scheduleAlpha();
    }, delay);
  }

  /**
   * 把舞台渲染到 1/8 分辨率的离屏纹理并读回 alpha 通道。
   * 相比全尺寸 extract（整场景重渲染 + 全量 GPU 回读），这里便宜 64 倍，
   * 消除了每 500ms 一次的周期性掉帧。
   */
  private refreshAlpha(): void {
    if (!this.app || this.destroyed || this.dragging || this.paused || document.hidden) return;
    const res = this.app.renderer.resolution;
    const wCss = Math.floor(this.app.renderer.width / res);
    const hCss = Math.floor(this.app.renderer.height / res);
    const aw = Math.max(1, Math.ceil(wCss / ALPHA_SCALE));
    const ah = Math.max(1, Math.ceil(hCss / ALPHA_SCALE));
    if (!this.alphaRt || this.alphaRt.width !== aw || this.alphaRt.height !== ah) {
      this.alphaRt?.destroy(true);
      this.alphaRt = PIXI.RenderTexture.create({
        width: aw,
        height: ah,
        scaleMode: PIXI.SCALE_MODES.LINEAR,
      });
    }
    try {
      // 关键：渲染到自定义 RT 时投影按 RT 尺寸计算，
      // 必须传入缩放矩阵把舞台坐标系（CSS 像素）压到 RT 尺寸，
      // 否则内容在 RT 可见区之外，得到全空纹理。
      const m = new PIXI.Matrix().scale(1 / ALPHA_SCALE, 1 / ALPHA_SCALE);
      this.app.renderer.render(this.app.stage, {
        renderTexture: this.alphaRt,
        transform: m,
      });
      const pixels = this.app.renderer.extract.pixels(this.alphaRt) as Uint8Array;
      this.alphaCache = pixels;
      this.alphaW = aw;
      this.alphaH = ah;
    } catch {
      // 窗口隐藏等场景下渲染/读取可能失败，静默跳过本次
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    if (this.alphaTimer !== null) window.clearTimeout(this.alphaTimer);
    if (this.governTimer !== null) window.clearInterval(this.governTimer);
    this.unloadHeadParts();
    this.app?.ticker.remove(this.overlayTick);
    this.overlayAdded = false;
    this.app?.ticker.remove(this.mouthTick);
    this.engine?.destroy();
    this.alphaRt?.destroy(true);
    this.app?.destroy(false, { children: true });
    // 同页热重载/组件重建时，旧 Application 会把共享 ticker 停掉；
    // 这里恢复它，避免新舞台 created 后一直空白。
    PIXI.Ticker.shared.start();
  }
}
