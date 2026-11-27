import test from 'node:test';
import assert from 'node:assert/strict';
import { SHEET_MAX_PIXELS, SHEET_MAX_SIDE, sheetScale } from '../src/pet/imaging.ts';

const frame = (n: number, width: number, height = width) => Array.from({ length: n }, () => ({ width, height }));

test('sheetScale: 尺寸不大时不缩放', () => {
  assert.equal(sheetScale(frame(1, 512)), 1);
  assert.equal(sheetScale(frame(64, 200)), 1); // 8×8 网格 1600×1600
  assert.equal(sheetScale([]), 1);
});

test('sheetScale: 帧很大时按单边上限缩', () => {
  const k = sheetScale(frame(1, 8000, 4000));
  assert.ok(k < 1);
  assert.ok(Math.abs(8000 * k - SHEET_MAX_SIDE) < 1e-6, `scaled side ${8000 * k}`);
});

test('sheetScale: 张数多时按总像素上限缩', () => {
  // 64 张 2048²：8×8 网格 = 16384² = 2.7 亿像素，远超上限
  const frames = frame(64, 2048);
  const k = sheetScale(frames);
  const fw = Math.floor(2048 * k);
  const side = fw * 8;
  assert.ok(side <= SHEET_MAX_SIDE, `side ${side}`);
  assert.ok(fw * fw * 64 <= SHEET_MAX_PIXELS, `pixels ${fw * fw * 64}`);
  // 缩放后帧仍然可用（不是 0）
  assert.ok(fw >= 1);
});

test('sheetScale: 非正方形帧按最大边约束', () => {
  const k = sheetScale([{ width: 4000, height: 1000 }, { width: 4000, height: 1000 }, { width: 4000, height: 1000 }]);
  // 2 列：宽 8000 → 缩到 4096 以内
  assert.ok(Math.floor(4000 * k) * 2 <= SHEET_MAX_SIDE);
});
