/**
 * cvclk（BUG Clicker）导出目录 → petpack sprite 皮肤包 转换器。
 * 用法: node scripts/convert-cvclk.mjs <cvclk导出目录> <输出皮肤包目录>
 *
 * cvclk 导出 = character.json + 同画布分层 PNG（images_back1/2、head1-4、body、side1/2）
 *            + 头顶部件（parts[0].image / blinkImage）。渲染层在源应用里是程序化动画
 *            （呼吸/部件跳动），这里近似为 8 帧精灵图：
 *  0 idleA  back1+head1+side1+章鱼   1 idleB  同0但side2        （idle: 摆动+眨眼循环）
 *  2 blinkA back1+head2+side1+闭眼章鱼 3 blinkB 同2但side2         （sleep / idle 眨眼段）
 *  4 pressA back2+head3+side1+章鱼   5 pressB 同4但side2            （click/drag: 按下态，含"丸子头"发型）
 *  6 patA   back1+head4+side1+章鱼   7 patB   同6但side2            （pat: 爱心眼）
 * 帧条核对自官方预览图（正常/按下/闭眼/摸头 → back1/back2/back1/back1）。
 * 纯 Node 实现（zlib + 手写 PNG 编解码），无外部依赖。
 */
import { inflateSync, deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [srcArg, outArg, ...flags] = process.argv.slice(2);
if (!srcArg || !outArg) {
  console.error('用法: node scripts/convert-cvclk.mjs <cvclk导出目录> <输出皮肤包目录> [--no-part]');
  process.exit(1);
}
const SRC = resolve(srcArg);
const OUT = resolve(outArg);
/** --no-part：头顶部件不烤进帧里，改走 petpack headParts（可跳可眨可压扁） */
const NO_PART = flags.includes('--no-part');
/** --split：分层模式——主表=back+body，head/side 拆独立部件层（呼吸/视线只动头层） */
const SPLIT = flags.includes('--split');

// ---------- PNG 编解码 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(rgba, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 解码 8-bit PNG（RGBA/RGB/灰度/调色板，非隔行）→ {w, h, px: Buffer RGBA} */
function decodePng(file) {
  const b = readFileSync(file);
  if (b.readUInt32BE(0) !== 0x89504e47) throw new Error('not png: ' + file);
  let off = 8, w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  const idat = [];
  let plte = null, trns = null;
  while (off < b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('ascii', off + 4, off + 8);
    const data = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; color = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) {
    throw new Error(`不支持的 PNG ${file}: depth=${depth} interlace=${interlace}`);
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  if (!channels) throw new Error(`不支持的 colorType ${color}: ${file}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const bb = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += bb;
      else if (f === 3) v += (a + bb) >> 1;
      else if (f === 4) {
        const p = a + bb - c, pa = Math.abs(p - a), pb = Math.abs(p - bb), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? bb : c;
      }
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * channels;
      if (color === 6) {
        out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3];
      } else if (color === 2) {
        out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255;
      } else if (color === 0) {
        out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = 255;
      } else if (color === 3) {
        const idx = cur[s];
        out[o] = plte[idx * 3]; out[o + 1] = plte[idx * 3 + 1]; out[o + 2] = plte[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else {
        out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = cur[s + 1];
      }
    }
    prev = cur;
  }
  return { w, h, px: out };
}

/** 直通 alpha 的 src-over 合成（两画布同尺寸） */
function over(dst, src) {
  for (let i = 0; i < dst.length; i += 4) {
    const sa = src[i + 3];
    if (sa === 0) continue;
    if (sa === 255) {
      dst[i] = src[i]; dst[i + 1] = src[i + 1]; dst[i + 2] = src[i + 2]; dst[i + 3] = 255;
      continue;
    }
    const da = dst[i + 3];
    const oa = sa + (da * (255 - sa)) / 255;
    if (oa === 0) { dst[i] = dst[i + 1] = dst[i + 2] = dst[i + 3] = 0; continue; }
    for (let c = 0; c < 3; c++) {
      dst[i + c] = Math.round((src[i + c] * sa + dst[i + c] * da * (255 - sa) / 255) / oa);
    }
    dst[i + 3] = Math.round(oa);
  }
}

/** 把 img 缩放后以左上角 (dx,dy) 盖到 800 画布上（最近邻 + 单像素 alpha-over） */
function stamp(canvas, img, scale, dx, dy, cw = 800, ch = 800) {
  const w = Math.round(img.w * scale), h = Math.round(img.h * scale);
  for (let y = 0; y < h; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= ch) continue;
    const sy = Math.min(img.h - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= cw) continue;
      const sx = Math.min(img.w - 1, Math.floor(x / scale));
      const sp = (sy * img.w + sx) * 4;
      const sa = img.px[sp + 3];
      if (sa === 0) continue;
      const t = (ty * cw + tx) * 4;
      const da = canvas.px[t + 3];
      const oa = sa + da * (255 - sa) / 255;
      if (oa === 0) continue;
      for (let c = 0; c < 3; c++) {
        canvas.px[t + c] = Math.round(
          (img.px[sp + c] * sa + canvas.px[t + c] * da * (255 - sa) / 255) / oa,
        );
      }
      canvas.px[t + 3] = Math.round(oa);
    }
  }
}

// ---------- 读取 cvclk 导出 ----------
const character = JSON.parse(readFileSync(join(SRC, 'character.json'), 'utf8'));
const img = (key) => {
  const rel = character.images?.[key];
  if (!rel) throw new Error(`character.json 缺少 images.${key}`);
  return decodePng(join(SRC, rel));
};
const back1 = img('back1'), back2 = img('back2'), body = img('body');
const head1 = img('head1'), head2 = img('head2'), head3 = img('head3'), head4 = img('head4');
const side1 = img('side1'), side2 = img('side2');
const part = character.parts?.[0];
const octoOpen = part ? decodePng(join(SRC, part.image)) : null;
const octoBlink = part?.blinkImage ? decodePng(join(SRC, part.blinkImage)) : octoOpen;

// 头顶部件摆放：源预览未渲染部件，这里按"蹲在头顶"取值——
// 章鱼身体（alpha 包围盒）底边贴到 y=205（头饰上沿），水平居中 400；缩放 0.65（parts[0].Size=65）。
let OCTO = null;
if (octoOpen) {
  const S = 0.65;
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
  for (let y = 0; y < octoOpen.h; y++) {
    for (let x = 0; x < octoOpen.w; x++) {
      if (octoOpen.px[(y * octoOpen.w + x) * 4 + 3] > 8) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  const dx = Math.round(400 - (minX + (maxX - minX) / 2) * S);
  const dy = Math.round(205 - maxY * S);
  OCTO = { S, dx, dy };
}

const CW = back1.w, CH = back1.h;
// --no-part 模式：部件拷贝进皮肤包 + headParts 配置（锚点 = 原摆放位置 → 可见盒比例）
let HEAD_PARTS = null;
if (NO_PART && octoOpen && OCTO) {
  const S = OCTO.S;
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
  for (let y = 0; y < octoOpen.h; y++) {
    for (let x = 0; x < octoOpen.w; x++) {
      if (octoOpen.px[(y * octoOpen.w + x) * 4 + 3] > 8) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  // 部件摆放参照：内容底边 y=205、中心 x=400（与烤帧模式一致）。
  // 可见盒先按"无部件帧"估（bx0/by0 在后面才算，这里用整幅画布兜底再校正）。
  // 锚点相对主帧布局区（裁剪框拟合后的区域，稳定且不含覆盖层）：
  // 章鱼身体底边坐在头发上（y=255，头饰下方）、中心 x=400 → 裁剪框内比例
  HEAD_PARTS = [{
    image: 'headpart.png',
    ...(octoBlink && part?.blinkImage ? { blinkImage: 'headpart-blink.png' } : {}),
    anchor: { fx: (400 - 83) / 633, fy: (255 - 49) / 652 },
    size: Math.min(0.6, Math.max(0.08, ((maxX - minX) * S * 1.15) / 633)),
    hopEvery: character.parts?.[0]?.settings?.Every ?? 1600,
    hopHeight: Math.min(40, character.parts?.[0]?.settings?.Hop ?? 14),
    press: character.parts?.[0]?.settings?.Press !== false,
    shadow: { alpha: (character.parts?.[0]?.settings?.ShAlpha ?? 0.3) },
  }];
}
function composite(layers) {
  const c = { w: CW, h: CH, px: Buffer.alloc(CW * CH * 4) };
  for (const l of layers) over(c.px, l.px);
  return c;
}
function withOcto(base, octo) {
  if (octo && OCTO) stamp(base, octo, OCTO.S, OCTO.dx, OCTO.dy, CW, CH);
  return base;
}

const plan = [
  [back1, head1, side1, octoOpen],  // 0 idleA
  [back1, head1, side2, octoOpen],  // 1 idleB
  [back1, head2, side1, octoBlink], // 2 blinkA
  [back1, head2, side2, octoBlink], // 3 blinkB
  [back2, head3, side1, octoOpen],  // 4 pressA
  [back2, head3, side2, octoOpen],  // 5 pressB
  [back1, head4, side1, octoOpen],  // 6 patA
  [back1, head4, side2, octoOpen],  // 7 patB
];
const frames = plan.map(([back, head, side, octo]) =>
  withOcto(composite([back, body, head, side]), NO_PART ? null : octo),
);

// 分层模式：头/配件层独立裁剪盒（各层在 800 画布里原点对齐，所有帧同位）
const LAYER_BBOX = (imgs) => {
  let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (const im of imgs) {
    for (let y = 0; y < im.h; y++) {
      for (let x = 0; x < im.w; x++) {
        if (im.px[(y * im.w + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
    }
  }
  return { x0, y0, x1, y1 };
};

// 全帧 union alpha 包围盒 + 边距
let bx0 = 1e9, by0 = 1e9, bx1 = -1, by1 = -1;
for (const f of frames) {
  for (let y = 0; y < f.h; y++) {
    for (let x = 0; x < f.w; x++) {
      if (f.px[(y * f.w + x) * 4 + 3] > 8) {
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
        if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
    }
  }
}
const PAD = 8;
const cx0 = Math.max(0, bx0 - PAD), cy0 = Math.max(0, by0 - PAD);
const frameW = Math.min(CW, bx1 + PAD) - cx0;
const frameH = Math.min(CH, by1 + PAD) - cy0;
console.log(`内容包围盒 x${bx0}-${bx1} y${by0}-${by1} → 帧 ${frameW}x${frameH}`);

// 4 列网格 sheet
const COLS = 4;
const rows = Math.ceil(frames.length / COLS);
const W = frameW * COLS, H = frameH * rows;
const sheet = Buffer.alloc(W * H * 4);
frames.forEach((f, i) => {
  const col = i % COLS, row = Math.floor(i / COLS);
  for (let y = 0; y < frameH; y++) {
    const sy = cy0 + y;
    for (let x = 0; x < frameW; x++) {
      const sx = cx0 + x;
      const o = ((row * frameH + y) * W + col * frameW + x) * 4;
      if (sx >= f.w || sy >= f.h) continue;
      const s = (sy * f.w + sx) * 4;
      sheet[o] = f.px[s]; sheet[o + 1] = f.px[s + 1];
      sheet[o + 2] = f.px[s + 2]; sheet[o + 3] = f.px[s + 3];
    }
  }
});

// ---------- 分层模式：主表 + head/side 部件表 ----------
function gridSheet(layerFrames, bbox) {
  const fw = bbox.x1 - bbox.x0 + 1, fh = bbox.y1 - bbox.y0 + 1;
  const w = fw * COLS, h = fh * rows;
  const buf = Buffer.alloc(w * h * 4);
  layerFrames.forEach((f, i) => {
    const col = i % COLS, row = Math.floor(i / COLS);
    for (let y = 0; y < fh; y++) {
      const sy = bbox.y0 + y;
      for (let x = 0; x < fw; x++) {
        const sx = bbox.x0 + x;
        const o = ((row * fh + y) * w + col * fw + x) * 4;
        if (sx >= f.w || sy >= f.h) continue;
        const sp = (sy * f.w + sx) * 4;
        buf[o] = f.px[sp]; buf[o + 1] = f.px[sp + 1];
        buf[o + 2] = f.px[sp + 2]; buf[o + 3] = f.px[sp + 3];
      }
    }
  });
  return { buf, w, h, fw, fh };
}

let SPLIT_PARTS = null;
let SPLIT_SHEETS = null;
if (SPLIT) {
  const heads = plan.map(([, head]) => head);
  const sides = plan.map(([, , side]) => side);
  const hb = LAYER_BBOX(heads);
  const sb = LAYER_BBOX(sides);
  const headG = gridSheet(heads, hb);
  const sideG = gridSheet(sides, sb);
  SPLIT_SHEETS = [
    { name: 'sheet-head.png', ...headG },
    { name: 'sheet-side.png', ...sideG },
  ];
  SPLIT_PARTS = [
    {
      sheet: 'sheet-head.png', frameW: headG.fw, frameH: headG.fh, cols: COLS,
      offsetX: hb.x0 - cx0, offsetY: hb.y0 - cy0, role: 'head',
    },
    {
      sheet: 'sheet-side.png', frameW: sideG.fw, frameH: sideG.fh, cols: COLS,
      offsetX: sb.x0 - cx0, offsetY: sb.y0 - cy0,
    },
  ];
}

// ---------- petpack.json ----------
const clickTexts = [...new Set([...(character.lines ?? []), ...(character.idleLines ?? [])])];
const accent = /^#?([0-9a-fA-F]{6})/.exec(character.bubbleStyle?.line ?? '')?.[1] ?? 'ee85b1';
// 提醒场景台词：cvclk 的 sp_<kind>_before/after → manifest.remindLines
const remindLines = {};
for (const kind of ['alarm', 'pill', 'water', 'todo']) {
  const before = character[`sp_${kind}_before`] ?? [];
  const after = character[`sp_${kind}_after`] ?? [];
  if (before.length || after.length) {
    remindLines[kind] = {
      ...(before.length ? { before: before.map(String) } : {}),
      ...(after.length ? { after: after.map(String) } : {}),
    };
  }
}

// 作者权利声明：cvclk author（"yes"/"no" 布尔化）→ manifest.rights
const A = character.author ?? {};
const rights = {
  ...(A.link ? { link: String(A.link).slice(0, 120) } : {}),
  ...(A.memo ? { memo: String(A.memo).slice(0, 100) } : {}),
  stream: A.stream === 'yes',
  edit: A.edit === 'yes',
  redistribute: A.redistribute === 'yes',
  credit: A.credit === 'yes',
  ...(Array.isArray(A.warn) && A.warn.length ? { warn: A.warn.map((w) => String(w).slice(0, 20)).slice(0, 8) } : {}),
  ...(A.warnEtc ? { warnEtc: String(A.warnEtc).slice(0, 60) } : {}),
};

const manifest = {
  id: 'qianbaobao',
  name: character.name ?? '千宝宝',
  version: '1.0.0',
  author: character.author?.name ?? '',
  rights,
  engine: 'sprite',
  sprite: {
    sheet: 'sheet.png', frameW, frameH, cols: COLS,
    ...(SPLIT_PARTS ? { parts: SPLIT_PARTS } : {}),
  },
  ...(character.breathe !== false || SPLIT
    ? { breathe: { amp: 5, periodMs: character.breathMs ?? 3400 } }
    : {}),

  animations: {
    // 待机只摆动（用户要求：待机不眨眼；闭眼帧留给 sleep）
    idle: { frames: [0, 1], fps: 2, loop: true },
    walk: { frames: [0, 1], fps: 4, loop: true },
    // 点击/摸头短促化：快帧一闪即回（配合按压弹簧回弹 = Q 弹手感）
    click: { frames: [4, 5], fps: 8, loop: false, back: 'idle' },
    drag: { frames: [4, 5], fps: 2, loop: true },
    pat: { frames: [6, 7], fps: 4, loop: false, back: 'idle' },
    sleep: { frames: [2, 3], fps: 1, loop: true },
  },
  interactions: {
    clickSounds: ['sounds/pop.wav'],
    clickTexts,
  },
  ...(HEAD_PARTS ? { headParts: HEAD_PARTS } : {}),
  ...(Object.keys(remindLines).length ? { remindLines } : {}),
  bubble: { theme: 'light', accent: `#${accent}` },
  persona: {
    prompt:
      `你是「${character.name ?? '千宝宝'}」（作者：${character.author?.name ?? '未知'}），` +
      '一个紫发哥特女仆造型的桌宠，头顶蹲着一只会眨眼的紫色章鱼猫。' +
      '说话慵懒粘人，偶尔冒出这些台词：' +
      (clickTexts.length ? clickTexts.map((l) => `「${l}」`).join('') : '') +
      '。回复保持简短可爱。',
  },
};

// ---------- 点击音效 pop.wav（下滑正弦 + 衰减包络，与内置史莱姆同款） ----------
function makePopWav() {
  const sr = 22050;
  const dur = 0.13;
  const n = Math.floor(sr * dur);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 560 + 420 * (1 - t / dur);
    const env = Math.pow(1 - t / dur, 1.6);
    const v = Math.sin(2 * Math.PI * f * t) * env * 0.55;
    data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + data.length, 4);
  hdr.write('WAVE', 8);
  hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sr, 24);
  hdr.writeUInt32LE(sr * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(data.length, 40);
  return Buffer.concat([hdr, data]);
}

// ---------- 落盘 ----------
mkdirSync(join(OUT, 'sounds'), { recursive: true });
if (NO_PART && octoOpen) {
  // 部件图按 800 画布坐标摆正后拷贝（内容即 headpart.png / headpart-blink.png）
  writeFileSync(join(OUT, 'headpart.png'), encodePng(octoOpen.px, octoOpen.w, octoOpen.h));
  if (octoBlink && part?.blinkImage) writeFileSync(join(OUT, 'headpart-blink.png'), encodePng(octoBlink.px, octoBlink.w, octoBlink.h));
}
writeFileSync(join(OUT, 'sheet.png'), encodePng(sheet, W, H));
if (SPLIT_SHEETS) {
  for (const g of SPLIT_SHEETS) {
    writeFileSync(join(OUT, g.name), encodePng(g.buf, g.w, g.h));
    console.log(`  ${g.name} ${g.w}x${g.h}（帧 ${g.fw}x${g.fh}）`);
  }
}
writeFileSync(join(OUT, 'petpack.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(OUT, 'sounds', 'pop.wav'), makePopWav());
console.log(`已生成: ${OUT}
  sheet.png ${W}x${H}（${frames.length} 帧 @${frameW}x${frameH}）
  petpack.json（${manifest.animations ? Object.keys(manifest.animations).join('/') : ''}）
  sounds/pop.wav`);

// 供人工目检：首帧/idleB/按下/摸头 四帧合成图（输出目录旁 _cvclk_preview_*.png）
const here = dirname(fileURLToPath(import.meta.url));
for (const idx of [0, 1, 4, 6]) {
  const f = frames[idx];
  writeFileSync(join(here, `_cvclk_preview_f${idx}.png`), encodePng(f.px, f.w, f.h));
}
console.log('目检图: scripts/_cvclk_preview_f{0,1,4,6}.png');
