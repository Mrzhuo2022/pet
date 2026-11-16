import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLinesText, serializeLines, decodeLinesBytes } from '../src/pet/linesFile.ts';

const SAMPLE = [
  '# 桌宠台词包 · 千宝宝',
  '# 注释行',
  '',
  '[点击台词]',
  '妈妈',
  '阿一古',
  '',
  '[待机闲聊]',
  '哦哦',
  '',
  '[闹钟响起]',
  '到点了！',
  '',
  '[吃药确认]',
  '我吃完啦！',
].join('\n');

test('parseLinesText: 节标题/别名/注释/空行', () => {
  const r = parseLinesText(SAMPLE);
  assert.deepEqual(r.click, ['妈妈', '阿一古']);
  assert.deepEqual(r.idle, ['哦哦']);
  assert.deepEqual(r.remind.alarm?.before, ['到点了！']);
  assert.deepEqual(r.remind.pill?.after, ['我吃完啦！']);
  assert.equal(r.remind.water, undefined);
});

test('parseLinesText: 英文别名与样式前缀剥离', () => {
  const r = parseLinesText(['[lines]', '{喊} 限时一条', '[idle]', 'x\\ny'].join('\n'));
  assert.deepEqual(r.click, ['限时一条']);
  assert.deepEqual(r.idle, ['x\ny']);
});

test('parseLinesText: 未知节与顶层行忽略', () => {
  const r = parseLinesText(['[乱写的节]', '不该出现', '裸行也不出现', '[点击台词]', '正常'].join('\n'));
  assert.deepEqual(r.click, ['正常']);
});

test('serializeLines → parseLinesText 往返一致', () => {
  const spec = {
    name: '测试',
    click: ['妈妈', '李梓韬我的外卖呢？'],
    idle: ['哦哦'],
    remind: {
      alarm: { before: ['到点了'], after: ['知道啦'] },
      water: { before: ['喝口水'] },
    },
  };
  const text = serializeLines(spec);
  const r = parseLinesText(text);
  assert.deepEqual(r.click, spec.click);
  assert.deepEqual(r.idle, spec.idle);
  assert.deepEqual(r.remind.alarm, spec.remind.alarm);
  assert.deepEqual(r.remind.water, spec.remind.water);
  assert.ok(text.startsWith('# 桌宠台词包 · 测试'));
});

test('decodeLinesBytes: UTF-8 优先，GBK 回退', () => {
  const utf8 = new TextEncoder().encode('# 桌宠台词包\n[点击台词]\n妈妈');
  assert.ok(decodeLinesBytes(utf8).includes('妈妈'));
  // GBK 编码的「妈妈」= C2 E8 C2 E8
  const gbk = new Uint8Array([0x5b, 0xe3, 0xe3, 0xbb, 0xb0, 0x5d, 0x0d, 0x0a, 0xc2, 0xe8, 0xc2, 0xe8]);
  const decoded = decodeLinesBytes(gbk);
  assert.ok(decoded.includes('妈妈'), `GBK 应回退解码，实际 ${JSON.stringify(decoded)}`);
});

test('decodeLinesBytes: BOM 剥离', () => {
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0x42]);
  assert.equal(decodeLinesBytes(withBom), 'AB');
});

test('serializeLines → parseLinesText: 行首标记/反斜杠/字面 \n 对称转义', () => {
  const spec = {
    name: '转义',
    click: ['[看着像节标题]', '# 看着像注释', '// 也像注释', '字面 \\n 不是换行', '反斜杠 \\ 结尾', '真换行\n第二行'],
  };
  const r = parseLinesText(serializeLines(spec));
  assert.deepEqual(r.click, spec.click);
});
