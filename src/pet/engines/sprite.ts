import * as PIXI from 'pixi.js';
import type { PetpackManifest, PetpackAnimation } from '../petpack';
import { resolveUrl } from '../petpack';
import type { MotionFeedback } from '../motionText';
import type { SemanticAction } from '../types';
import { beatSpringStep, engineDisplayScale, fitScale, type BeatPart, type MotionPlayOpts, type PetEngine } from './types';

interface PartRuntime {
  sprite: PIXI.AnimatedSprite;
  textures: PIXI.Texture[];
  role?: 'head';
}

/** 资源版本序号：每次加载唯一，配合时间戳绕过 PIXI.Assets 的 URL 缓存。
 *  编辑器保存后热重载要拿到新图；序号保证并发加载不共享 URL，
 *  避免过期一方 destroy 时 unload 误伤在用的另一方 */
let assetSeq = 0;
function freshUrl(rel: string, baseUrl: string): string {
  return `${resolveUrl(rel, baseUrl)}?v=${Date.now()}_${++assetSeq}`;
}

/**
 * 精灵图引擎：sheet.png 网格切帧，语义动作映射到帧序列。
 * 支持可选的 sprite.parts 分层：部件复用主表的动作帧号，各层同步播放；
 * 部件帧可独立裁切（offsetX/Y 为部件左上角在主帧里的位置），拼回主帧坐标系。
 * 循环动画重复调用不重启；单次动画（loop:false）播完回到 back（默认 idle）。
 */
export class SpriteEngine implements PetEngine {
  readonly root = new PIXI.Container();
  private content = new PIXI.Container();
  private base?: PIXI.AnimatedSprite;
  private baseTextures: PIXI.Texture[] = [];
  private parts: PartRuntime[] = [];
  /** 本实例经 Assets.load 加载过的资源 URL（destroy 时逐个 unload，释放显存与缓存） */
  private loadedUrls: string[] = [];
  // ---------- 分层头部动效（role:'head' 部件：呼吸 + 视线跟随，身体不动） ----------
  private headIdx = -1;
  private headBaseX = 0;
  private headBaseY = 0;
  private headMotion: { breathAmp: number; breathPeriodMs: number } | null = null;
  // ---------- 节拍点头弹簧（像素，仅头层） ----------
  private beatOff = 0;
  private beatVel = 0;
  private beatAt = 0;
  // ---------- 单层皮肤的节拍挤压缩放（没有头层时的替代：果冻式跟拍） ----------
  private squashOff = 0;
  private squashVel = 0;
  private squashAt = 0;
  // ---------- 节拍左右摇摆（头层摆头 / 单层整体轻摆，每拍换边） ----------
  private swayOff = 0;
  private swayVel = 0;
  private swayAt = 0;
  private swayDir: 1 | -1 = 1;
  /** 本次律动是否走头部：head 模式摆头层，body/auto 摆整体（避免头身分离） */
  private swayHead = true;
  /** layout 写入的整体基准 x（摇摆叠加在它之上） */
  private posX = 0;
  private manifest?: PetpackManifest;
  private frameW = 0;
  private frameH = 0;
  /** 清单 displayScale：画布内容偏大的皮肤整体调小（进 naturalSize，layout 随窗口自适应） */
  private displayScale = 1;
  private currentKey = '';
  private facing: 1 | -1 = 1;
  private scale = 1;
  /** 主表正在播单次（非循环）动作：松手回 idle 时行为层据此不立刻重播截断它 */
  private oneShot = false;

  async load(baseUrl: string, manifest: PetpackManifest): Promise<void> {
    this.manifest = manifest;
    this.displayScale = engineDisplayScale(manifest.displayScale);
    const sp = manifest.sprite;
    if (!sp) throw new Error('sprite 引擎缺少 sprite 元数据');

    const sheetUrl = freshUrl(sp.sheet, baseUrl);
    this.loadedUrls.push(sheetUrl);
    const sheet = await PIXI.Assets.load<PIXI.Texture>(sheetUrl);
    let max = 0;
    for (const anim of Object.values(manifest.animations)) {
      anim?.frames?.forEach((f) => (max = Math.max(max, f)));
    }

    this.frameW = sp.frameW;
    this.frameH = sp.frameH;
    this.baseTextures = this.slice(sheet, sp.frameW, sp.frameH, sp.cols, max);
    this.base = new PIXI.AnimatedSprite([this.baseTextures[0]!]);
    this.base.anchor.set(0.5, 1);
    this.base.position.set(0, 0);
    this.content.addChild(this.base);

    for (const part of sp.parts ?? []) {
      const partUrl = freshUrl(part.sheet, baseUrl);
      this.loadedUrls.push(partUrl);
      const partSheet = await PIXI.Assets.load<PIXI.Texture>(partUrl);
      const textures = this.slice(partSheet, part.frameW, part.frameH, part.cols, max);
      const sprite = new PIXI.AnimatedSprite([textures[0]!]);
      sprite.anchor.set(0, 0);
      // content 原点 = 主帧底边中心；部件坐标换算到主帧左上角
      sprite.position.set(part.offsetX - sp.frameW / 2, part.offsetY - sp.frameH);
      this.content.addChild(sprite);
      this.parts.push({ sprite, textures, role: part.role });
    }

    this.root.addChild(this.content);
    // 头层基准位（动效在此之上叠加）
    const hi = this.parts.findIndex((p) => p.role === 'head');
    if (hi >= 0) {
      this.headIdx = hi;
      this.headBaseX = this.parts[hi]!.sprite.position.x;
      this.headBaseY = this.parts[hi]!.sprite.position.y;
    }
  }

  /** 配置头层动效（呼吸转移到头层；cfg = null 关闭） */
  setHeadMotion(cfg: { breathAmp: number; breathPeriodMs: number } | null): void {
    this.headMotion = cfg;
  }

  /**
   * 节拍律动：
   * - head：只动头层（头层与身体脱节的皮肤别用）；
   * - body / auto：底部锚定挤压 + 左右轻摆（默认路径，最安全）；
   * - 没有头层却要求 head 时返回 false，交给调用方降级。
   */
  beatNod(strength: number, part: BeatPart = 'auto'): boolean {
    const s = Math.min(2, Math.max(0.2, strength));
    const now = performance.now();
    const hasHead = this.headIdx >= 0;
    if (part === 'head' && !hasHead) return false;
    const useHead = part === 'head' && hasHead;
    this.swayHead = useHead;
    if (useHead) {
      this.beatVel += 160 * s;
      this.beatAt = now;
    } else {
      if (!this.base) return false;
      this.squashVel += 2.0 * s;
      this.squashAt = now;
    }
    // 每拍左右交替轻摆；身体路径幅度略小（避免整只左右抽动）
    this.swayDir = this.swayDir === 1 ? -1 : 1;
    this.swayVel += (useHead ? 70 : 55) * s * this.swayDir;
    this.swayAt = now;
    return true;
  }

  /** 每帧推进：呼吸/节拍点头（头层） + 左右摇摆 + 挤压缩放（单层皮肤） */
  tickHeadMotion(now: number): void {
    // 摇摆先算：头层摆头、单层皮肤整体轻摆
    let sway = 0;
    if (this.swayOff !== 0 || this.swayVel !== 0) {
      const dt = Math.min((now - this.swayAt) / 1000, 0.05);
      this.swayAt = now;
      const next = beatSpringStep(this.swayOff, this.swayVel, dt);
      this.swayOff = next.off;
      this.swayVel = next.vel;
      sway = this.swayOff;
    }
    if (this.headIdx >= 0) {
      const p = this.parts[this.headIdx]!;
      let y = this.headBaseY;
      const m = this.headMotion;
      if (m && m.breathAmp > 0) {
        y -=
          m.breathAmp *
          (0.5 - 0.5 * Math.cos(((now % m.breathPeriodMs) / m.breathPeriodMs) * Math.PI * 2));
      }
      if (this.beatOff !== 0 || this.beatVel !== 0) {
        const dt = Math.min((now - this.beatAt) / 1000, 0.05);
        this.beatAt = now;
        const next = beatSpringStep(this.beatOff, this.beatVel, dt);
        this.beatOff = next.off;
        this.beatVel = next.vel;
        y += this.beatOff;
      }
      // 只有 head 模式才平移头层；body/auto 的摇摆交给整只（否则头身会分开）
      p.sprite.position.set(this.swayHead ? this.headBaseX + sway : this.headBaseX, y);
    }
    // 有头层且走 head 模式时也每帧复位 content：避免刚从 body 切到 head 时残留摇摆偏移
    this.content.position.x = this.posX + (this.headIdx >= 0 && this.swayHead ? 0 : sway);
    // 单层皮肤：以底边为锚点做挤压（content 原点 = 主帧底边中心）
    if (this.squashOff !== 0 || this.squashVel !== 0) {
      const dt = Math.min((now - this.squashAt) / 1000, 0.05);
      this.squashAt = now;
      const next = beatSpringStep(this.squashOff, this.squashVel, dt);
      this.squashOff = Math.max(-0.25, Math.min(0.25, next.off));
      this.squashVel = next.vel;
      // 叠加在布局缩放/朝向之上；弹簧归零时恢复为原缩放
      const sx = 1 + this.squashOff * 0.5;
      const sy = 1 - this.squashOff;
      this.content.scale.set(this.scale * this.facing * sx, this.scale * sy);
    }
  }

  private slice(
    sheet: PIXI.Texture,
    frameW: number,
    frameH: number,
    cols: number,
    max: number,
  ): PIXI.Texture[] {
    const textures: PIXI.Texture[] = [];
    // 帧数按 sheet 实际容纳的网格数封顶：清单帧号越界（坏配置）时不生成
    // 越界纹理，缺帧由 apply 的 textures[i] ?? textures[0] 兜底
    const rows = Math.max(1, Math.floor(sheet.height / frameH));
    const count = Math.min(max + 1, cols * rows);
    for (let i = 0; i < count; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      textures.push(
        new PIXI.Texture(sheet.baseTexture, new PIXI.Rectangle(col * frameW, row * frameH, frameW, frameH)),
      );
    }
    return textures;
  }

  layout(width: number, height: number): void {
    if (!this.base) return;
    const s = fitScale(this.frameW, this.frameH, width, height);
    this.scale = s;
    this.posX = width / 2;
    this.content.position.set(this.posX, height);
    this.content.scale.set(s * this.facing, s);
  }

  setFacing(dir: 1 | -1): void {
    this.facing = dir;
    this.content.scale.x = this.scale * dir;
  }

  /**
   * 自然尺寸：主帧画布在参考窗口下的显示尺寸（确定性几何计算）。
   * 部件都在主帧坐标范围内，不影响占位。
   * displayScale 只进这里：窗口尺寸由 natural 推导，layout 的 fitScale
   * 会对着缩小后的窗口重新适配，系数天然只生效一次。
   */
  naturalSize(refW: number, refH: number): { w: number; h: number } {
    const s = fitScale(this.frameW, this.frameH, refW, refH) * this.displayScale;
    return { w: this.frameW * s, h: this.frameH * s };
  }

  play(action: SemanticAction, opts?: MotionPlayOpts): MotionFeedback | undefined {
    const manifest = this.manifest;
    const base = this.base;
    if (!base || !manifest) return undefined;
    const mapped = manifest.animations[action];
    const anim: PetpackAnimation | undefined = mapped ?? manifest.animations.idle;
    if (!anim?.frames?.length) return undefined;
    const key = mapped ? action : 'idle';

    // 循环动画已在播时重复调用不重启（idle 轮换等场景）
    if (!opts?.oneShot && key === this.currentKey && anim.loop !== false) return;
    this.currentKey = key;
    // 单次播放：把 loop:true 的动作临时改成一次性 + 回 idle
    const eff: PetpackAnimation =
      opts?.oneShot && anim.loop !== false
        ? { ...anim, loop: false, back: anim.back ?? 'idle' }
        : anim;

    this.apply(base, this.baseTextures, eff, true);
    for (const part of this.parts) this.apply(part.sprite, part.textures, eff, false);
  }

  /** 播放一条显式绑定（时段问候等）：帧序列直接套用，不做去重 */
  playBinding(
    binding: PetpackAnimation,
    _action?: SemanticAction,
    _opts?: MotionPlayOpts,
  ): MotionFeedback | undefined {
    const base = this.base;
    if (!base || !binding.frames?.length) return undefined;
    this.currentKey = '';
    this.apply(base, this.baseTextures, binding, true);
    for (const part of this.parts) this.apply(part.sprite, part.textures, binding, false);
    // sprite 没有 motionText，反馈仅作占位（气泡走 clickTexts 回退）
    return { action: 'idle', group: 'frames', index: binding.frames[0] ?? 0 };
  }

  private apply(
    sprite: PIXI.AnimatedSprite,
    textures: PIXI.Texture[],
    anim: PetpackAnimation,
    isBase: boolean,
  ): void {
    sprite.textures = anim.frames!.map((i) => textures[i] ?? textures[0]!);
    sprite.animationSpeed = (anim.fps ?? 4) / 60;
    sprite.loop = anim.loop !== false;
    sprite.onComplete =
      isBase && !sprite.loop
        ? () => {
            this.play(anim.back ?? 'idle');
          }
        : undefined;
    if (isBase) this.oneShot = !sprite.loop;
    sprite.gotoAndPlay(0);
  }

  /** 主表是否正在播单次（非循环）动作（播完经 back 自动回 idle） */
  playingOneShot(): boolean {
    return this.oneShot;
  }

  destroy(): void {
    // 切帧纹理与精灵先清理（它们引用 sheet 的 baseTexture，但不拥有它）
    for (const part of this.parts) {
      for (const t of part.textures) t.destroy();
      part.sprite.destroy();
    }
    this.parts = [];
    this.headIdx = -1;
    this.headMotion = null;
    for (const t of this.baseTextures) t.destroy();
    this.baseTextures = [];
    this.base?.destroy();
    this.content.destroy({ children: true });
    this.root.destroy({ children: true });
    // sheet 基础纹理由 Assets 管理：经 unload 销毁（含 baseTexture）并清 URL 缓存，
    // 既释放显存又让下次重载取到新图。直接 destroy 会触发 Assets 警告且留缓存
    const urls = this.loadedUrls;
    this.loadedUrls = [];
    if (urls.length) void PIXI.Assets.unload(urls);
  }
}
