import * as PIXI from 'pixi.js';
import { resolveUrl, type PetpackHeadPart } from './petpack';

/** 主帧布局区（窗口 CSS 坐标，PetStage.layoutBox 提供） */
export interface FxOriginBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 头顶部件（参考 BUG Clicker headTop 槽位的思路重写）：
 * 蹲在桌宠头顶的小摆件，独立程序化动画——空闲跳一跳（squash&stretch）、
 * 点击压扁 + 闭眼（blinkImage 换帧，只在互动时眨）、地面椭圆影子（跳起时变淡）。
 * 与渲染引擎无关：挂在舞台覆盖层上，锚点 = 可见盒比例位置（挂点手工配，
 * 自动 visibleTop 会被"飘得更高的头发"顶跑）。
 * 部件内容按 alpha 包围盒自动裁边（素材画布常带大片透明）。
 */

/** 跳跃动画总时长 ms */
const HOP_MS = 460;
/** 压扁动画时长 ms */
const PRESS_MS = 170;
/** 眨眼闭眼时长 ms */
const BLINK_MS = 140;
/** 影子默认透明度 */
const SHADOW_ALPHA = 0.28;

/** 部件运行时 */
interface PartRuntime {
  root: PIXI.Container;
  sprite: PIXI.Sprite;
  shadow: PIXI.Graphics;
  texOpen: PIXI.Texture;
  texBlink: PIXI.Texture | null;
  /** 内容包围盒（原图像素） */
  bx0: number;
  by0: number;
  bw: number;
  bh: number;
  def: PetpackHeadPart;
  nextHopAt: number;
  hopT0: number;
  blinkT0: number;
  pressT0: number;
}

/** 跨源加载 Image（asset 协议必须带 crossOrigin，否则 canvas 被污染读不出像素） */
function loadImageEl(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('部件图加载失败'));
    im.src = url;
  });
}

/** 资源版本序号：每次加载唯一，配合时间戳绕过 PIXI.Assets 的 URL 缓存（热重载取新图）。
 *  序号保证并发加载不共享 URL，避免过期一方 destroy 时 unload 误伤在用的另一方 */
let assetSeq = 0;
function freshUrl(rel: string, baseUrl: string): string {
  return `${resolveUrl(rel, baseUrl)}?v=${Date.now()}_${++assetSeq}`;
}

/** 加载部件图并扫描 alpha 包围盒（浏览器 Canvas，一次性开销） */
async function loadPartTexture(url: string): Promise<{ tex: PIXI.Texture; bx0: number; by0: number; bw: number; bh: number }> {
  const [tex, img] = await Promise.all([PIXI.Assets.load<PIXI.Texture>(url), loadImageEl(url)]);
  const w = tex.width;
  const h = tex.height;
  let bx0 = 0;
  let by0 = 0;
  let bw = w;
  let bh = h;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (g) {
      g.drawImage(img, 0, 0);
      const data = g.getImageData(0, 0, w, h).data;
      let minX = w;
      let minY = h;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (data[(y * w + x) * 4 + 3]! > 8) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX >= 0) {
        bx0 = minX;
        by0 = minY;
        bw = maxX - minX + 1;
        bh = maxY - minY + 1;
      }
    }
  } catch {
    // 跨域等读不出像素：退回整图（部件位置可能略偏，不影响运行）
  }
  return { tex, bx0, by0, bw, bh };
}

export class HeadPartsController {
  private parts: PartRuntime[] = [];
  /** 本实例经 Assets.load 加载过的部件图 URL（destroy 时逐个 unload，释放显存与缓存） */
  private loadedUrls: string[] = [];

  constructor(
    private getSurface: () => PIXI.Container | null,
    private getBox: () => FxOriginBox | null,
  ) {}

  get alive(): boolean {
    return this.parts.length > 0;
  }

  async load(baseUrl: string, defs: PetpackHeadPart[]): Promise<void> {
    this.destroy();
    const surface = this.getSurface();
    if (!surface) return;
    for (const def of defs.slice(0, 3)) {
      try {
        const mainUrl = freshUrl(def.image, baseUrl);
        this.loadedUrls.push(mainUrl);
        const main = await loadPartTexture(mainUrl);
        let blink: { tex: PIXI.Texture; bx0: number; by0: number; bw: number; bh: number } | null = null;
        if (def.blinkImage) {
          const blinkUrl = freshUrl(def.blinkImage, baseUrl);
          this.loadedUrls.push(blinkUrl);
          blink = await loadPartTexture(blinkUrl);
        }
        const root = new PIXI.Container();
        const shadow = new PIXI.Graphics();
        const sprite = new PIXI.Sprite(main.tex);
        root.addChild(shadow);
        root.addChild(sprite);
        surface.addChild(root);
        const now = performance.now();
        this.parts.push({
          root,
          sprite,
          shadow,
          texOpen: main.tex,
          texBlink: blink?.tex ?? null,
          bx0: main.bx0,
          by0: main.by0,
          bw: main.bw,
          bh: main.bh,
          def,
          nextHopAt: now + 600 + Math.random() * 800,
          hopT0: -1,
          blinkT0: -1,
          pressT0: -1,
        });
      } catch {
        // 部件图加载失败：跳过该部件（桌宠本体不受影响）
      }
    }
  }

  /** 点击反馈：部件压扁一下；带眨眼帧的部件同时闭眼（只在互动时眨，待机不眨） */
  press(): void {
    const now = performance.now();
    for (const p of this.parts) {
      if (p.def.press !== false) {
        p.pressT0 = now;
        p.hopT0 = -1;
        p.nextHopAt = now + PRESS_MS + 500;
      }
      if (p.texBlink) p.blinkT0 = now;
    }
  }

  /** 渲染 tick（PetStage.onTick 注册；暂停随 ticker 冻结） */
  tick = (): void => {
    if (!this.parts.length) return;
    const box = this.getBox();
    const now = performance.now();
    for (const p of this.parts) {
      if (!box) {
        p.root.visible = false;
        continue;
      }
      p.root.visible = true;
      const fx = p.def.anchor?.fx ?? 0.5;
      const fy = p.def.anchor?.fy ?? 0.05;
      const sizeFrac = p.def.size ?? 0.25;
      const groundX = box.x + box.w * fx;
      const groundY = box.y + box.h * fy;
      const scale = (box.w * sizeFrac) / p.bw;
      // 跳跃调度
      const hopEvery = p.def.hopEvery ?? 1600;
      if (hopEvery > 0 && p.hopT0 < 0 && now >= p.nextHopAt && p.pressT0 < 0) {
        p.hopT0 = now;
        p.nextHopAt = now + hopEvery;
      }
      // 跳跃姿态
      let dy = 0;
      let sx = 1;
      let sy = 1;
      let air = 0;
      if (p.hopT0 >= 0) {
        const t = (now - p.hopT0) / HOP_MS;
        if (t >= 1) {
          p.hopT0 = -1;
        } else {
          // 0-0.18 下蹲蓄力 → 0.18-0.8 腾空（正弦弧）→ 0.8-1 落地压弹
          const height = (p.def.hopHeight ?? 14) * (box.h / 480);
          if (t < 0.18) {
            const q = t / 0.18;
            sy = 1 - 0.16 * Math.sin(q * Math.PI);
            sx = 1 + 0.1 * Math.sin(q * Math.PI);
          } else if (t < 0.8) {
            const q = (t - 0.18) / 0.62;
            dy = -height * Math.sin(q * Math.PI);
            air = Math.sin(q * Math.PI);
            sy = 1.08;
            sx = 0.94;
          } else {
            const q = (t - 0.8) / 0.2;
            sy = 1 - 0.14 * Math.sin(q * Math.PI);
            sx = 1 + 0.08 * Math.sin(q * Math.PI);
          }
        }
      }
      // 点击压扁（覆盖跳跃）
      if (p.pressT0 >= 0) {
        const t = (now - p.pressT0) / PRESS_MS;
        if (t >= 1) p.pressT0 = -1;
        else {
          const q = Math.sin(t * Math.PI);
          sy = 1 - 0.28 * q;
          sx = 1 + 0.18 * q;
        }
      }
      // 眨眼换帧：只在按压/摸头期闭眼（press() 置 blinkT0），待机不眨
      let tex = p.texOpen;
      if (p.texBlink && p.blinkT0 >= 0) {
        if (now - p.blinkT0 > BLINK_MS + PRESS_MS) p.blinkT0 = -1;
        else tex = p.texBlink;
      }
      if (p.sprite.texture !== tex) p.sprite.texture = tex;
      // 部件内容底边中心贴挂点（锚点 = 纹理左下角；内容 bbox 相对换算）。
      // 跳跃 dy 加在精灵上、影子留在地面：跳起时影子不跟飞。
      p.sprite.anchor.set(0, 1);
      const texH = p.texOpen.height;
      p.sprite.scale.set(scale * sx, scale * sy);
      p.sprite.position.set(
        -(p.bx0 + p.bw / 2) * scale * sx,
        (texH - p.by0 - p.bh) * scale * sy + dy,
      );
      p.root.position.set(groundX, groundY);
      // 接触影：椭圆中心收到接触线上方，大半藏在部件后面、只露出下缘弧线
      // （画在接触线下方会像一滩分离的水渍）；跳起变淡变小（留在地面）
      p.shadow.clear();
      const shAlpha = (p.def.shadow?.alpha ?? SHADOW_ALPHA) * (1 - 0.6 * air);
      const shW = (p.bw * scale * 0.72 * sx) / 2;
      const shH = Math.max(2, shW * 0.16);
      p.shadow.beginFill({ r: 40, g: 30, b: 38 }, shAlpha);
      p.shadow.drawEllipse(0, (p.def.shadow?.dy ?? 0) - shH * 0.4, shW, shH);
      p.shadow.endFill();
    }
  };

  destroy(): void {
    for (const p of this.parts) {
      p.sprite.destroy();
      p.shadow.destroy();
      p.root.destroy({ children: true });
    }
    this.parts = [];
    // 部件贴图（含 texOpen/texBlink）由 Assets 管理：经 unload 销毁并清 URL 缓存，
    // 释放显存且让热重载取到新图（此前 texOpen 从不销毁，反复换肤泄漏）
    const urls = this.loadedUrls;
    this.loadedUrls = [];
    if (urls.length) void PIXI.Assets.unload(urls);
  }
}
