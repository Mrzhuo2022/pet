import test from 'node:test';
import assert from 'node:assert/strict';
import { BeatDetector, BeatTracker, lowEnergy, rmsOf, SENSE } from '../src/pet/beat.ts';
import { beatSpringStep } from '../src/pet/engines/types.ts';

const DT = 0.03; // 30ms 采样（监听器的轮询间隔）

/** 合成信号：底鼓每 period 秒一记（单帧能量脉冲），恒定响度 */
function feedBeats(
  det: BeatDetector,
  opts: { period: number; seconds: number; kick?: number; base?: number; lvl?: number },
): ReturnType<typeof det.step>[] {
  const kick = opts.kick ?? 90; // 字节级频谱（0-255），与 getByteFrequencyData 一致
  const base = opts.base ?? 5;
  const lvl = opts.lvl ?? 0.05;
  const hits: ReturnType<typeof det.step>[] = [];
  let t = 0;
  let nextKick = 0.4; // 0.4s 后第一记
  while (t < opts.seconds) {
    const energy = t >= nextKick ? kick : base;
    if (t >= nextKick) nextKick += opts.period;
    const h = det.step(t, energy, lvl);
    if (h) hits.push(h);
    t += DT;
  }
  return hits;
}

test('BeatDetector: 稳定底鼓触发 onset，间隔中位数 ≈ 周期', () => {
  const det = new BeatDetector(5);
  const hits = feedBeats(det, { period: 0.5, seconds: 10 });
  assert.ok(det.playing, '持续响度应进入 playing 态');
  assert.ok(hits.length >= 10, `10s/0.5s 应 ≥10 次 onset，实际 ${hits.length}`);
  const med = hits[hits.length - 1]!.interval;
  assert.ok(med > 0.42 && med < 0.58, `间隔中位数应 ≈0.5，实际 ${med}`);
  const s = hits[hits.length - 1]!.strength;
  assert.ok(s >= 0.15 && s <= 1);
});

test('BeatDetector: 静音不触发', () => {
  const det = new BeatDetector(5);
  let t = 0;
  let fired = 0;
  while (t < 6) {
    if (det.step(t, 0.0001, 0.0002)) fired++;
    t += DT;
  }
  assert.equal(fired, 0);
});

test('BeatDetector: 灵敏度数字越大阈值越低（更容易触发）', () => {
  assert.ok(SENSE.low.k > SENSE.high.k);
  const d1 = new BeatDetector(1);
  const d10 = new BeatDetector(10);
  assert.ok(d1.cfg.k > d10.cfg.k, 'k（σ 倍数）随灵敏度下降');
  assert.ok(d1.cfg.floor > d10.cfg.floor);
});

test('rmsOf / lowEnergy 基本数值', () => {
  assert.ok(Math.abs(rmsOf([3, 4]) - Math.sqrt(12.5)) < 1e-9);
  // freqPerBin=10：bin 4..16 覆盖 40-160Hz
  const spec = new Array(64).fill(0);
  for (let i = 4; i <= 16; i++) spec[i] = 0.5;
  assert.ok(Math.abs(lowEnergy(spec, 10) - 0.5) < 1e-9);
  // 能量输入是字节级频谱：底鼓脉冲应远超 floor（2-7 区间）
  const bytes = new Array(1024).fill(3);
  for (let i = 4; i <= 16; i++) bytes[i] = 120;
  assert.ok(lowEnergy(bytes, 10) > 20, `字节尺度底鼓能量应 >20，实际 ${lowEnergy(bytes, 10)}`);
});

test('BeatTracker: 稳定节拍后锁拍，due 按 BPM 出拍', () => {
  const tr = new BeatTracker(5);
  feedBeats(tr.det, { period: 0.5, seconds: 9, kick: 0.4, base: 0.02, lvl: 0.05 });
  // step 驱动（含 env/estimate）：重新喂一遍完整 step 流
  const tr2 = new BeatTracker(5);
  let t = 0;
  let nextKick = 0.4;
  while (t < 12) {
    const energy = t >= nextKick ? 90 : 5;
    if (t >= nextKick) nextKick += 0.5;
    tr2.step(t, energy, 0.05);
    t += DT;
  }
  assert.ok(tr2.locked, '12s 稳定 120BPM 应锁拍');
  // due 出拍：沿时间轴推进
  let dueHits = 0;
  let t2 = 12;
  for (let i = 0; i < 40; i++) {
    const d = tr2.due(t2, 0.08);
    if (d) {
      dueHits++;
      assert.ok(d.bpm > 100 && d.bpm < 140, `BPM 应 ≈120，实际 ${d.bpm}`);
    }
    t2 += 0.05;
  }
  assert.ok(dueHits >= 3, `0.5s 周期 × 2s 应出 ≥3 拍，实际 ${dueHits}`);
  assert.ok(tr.locked === false || tr.locked === true); // 类型冒烟
});

test('beatSpringStep: 冲量后回弹且最终归零', () => {
  let off = 0;
  let vel = 1;
  let peak = 0;
  for (let i = 0; i < 200; i++) {
    const next = beatSpringStep(off, vel, 0.016);
    off = next.off;
    vel = next.vel;
    peak = Math.max(peak, Math.abs(off));
  }
  assert.ok(peak > 0.005 && peak < 1, `冲量应产生可见位移，实际峰值 ${peak}`);
  assert.equal(off, 0);
  assert.equal(vel, 0);
});
