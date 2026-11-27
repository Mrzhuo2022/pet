import test from 'node:test';
import assert from 'node:assert/strict';
import { feedSentenceBuffer, sentenceBubbleMs } from '../src/pet/chatBubble.ts';

test('单个完整句', () => {
  const r = feedSentenceBuffer('你好呀！');
  assert.deepEqual(r.sentences, ['你好呀！']);
  assert.equal(r.rest, '');
});

test('无标点尾巴留在缓冲', () => {
  const r = feedSentenceBuffer('正在思考这个问题的过程');
  assert.deepEqual(r.sentences, []);
  assert.equal(r.rest, '正在思考这个问题的过程');
});

test('一个 delta 多句', () => {
  const r = feedSentenceBuffer('第一句。第二句！第三句还没完');
  assert.deepEqual(r.sentences, ['第一句。', '第二句！']);
  assert.equal(r.rest, '第三句还没完');
});

test('流式分裂：句号跨 delta 到达', () => {
  const a = feedSentenceBuffer('好的');
  assert.equal(a.sentences.length, 0);
  const b = feedSentenceBuffer(a.rest + '。');
  assert.deepEqual(b.sentences, ['好的。']);
  assert.equal(b.rest, '');
});

test('连续分隔符与收尾引号并入同句', () => {
  const r = feedSentenceBuffer('真的吗？！「当然」');
  assert.deepEqual(r.sentences, ['真的吗？！']);
  assert.equal(r.rest, '「当然」'); // 引号内容无句末标点：留缓冲等下文
});

test('英文标点与换行', () => {
  const r = feedSentenceBuffer('Line one.\nLine two? tail');
  assert.deepEqual(r.sentences, ['Line one.', 'Line two?']);
  assert.equal(r.rest, ' tail');
});

test('双换行按段落切，单换行不切', () => {
  const r = feedSentenceBuffer('第一段没有标点\n\n第二段结束。');
  assert.deepEqual(r.sentences, ['第一段没有标点', '第二段结束。']);
  assert.equal(r.rest, '');
});

test('markdown 代码块不被切坏（无句读则整体留缓冲）', () => {
  const r = feedSentenceBuffer('```rust\nfn main() {}');
  assert.equal(r.sentences.length, 0);
  assert.equal(r.rest, '```rust\nfn main() {}');
});

test('省略号与分号', () => {
  const r = feedSentenceBuffer('嗯…;这样啊；');
  assert.deepEqual(r.sentences, ['嗯…;', '这样啊；']); // 连续分隔符并入同句
});

test('空串与纯空白', () => {
  assert.deepEqual(feedSentenceBuffer('').sentences, []);
  assert.equal(feedSentenceBuffer('  ').rest, '  ');
  // 纯空白+句号 → 空内容片段丢弃
  const r = feedSentenceBuffer('  。  ');
  assert.deepEqual(r.sentences, []);
  assert.equal(r.rest, '  ');
});

test('小数不切句：夹在两个数字之间的 ASCII 句点不算句末', () => {
  assert.deepEqual(feedSentenceBuffer('圆周率约是 3.14159。').sentences, ['圆周率约是 3.14159。']);
  assert.deepEqual(feedSentenceBuffer('今天是 2026.11.27.').sentences, ['今天是 2026.11.27.']);
  // 句尾的句点（后面是空格/结尾）照常切；版本号里的点也不切
  assert.deepEqual(feedSentenceBuffer('版本 v1.2 发布了.').sentences, ['版本 v1.2 发布了.']);
  // 固有限制：小数的后半截还没到时，无法知道「3.」是小数点还是句末，照常切句
  assert.deepEqual(feedSentenceBuffer('等 3.').sentences, ['等 3.']);
});

test('气泡时长按字数伸缩且有上下限', () => {
  assert.equal(sentenceBubbleMs('短。', 2600), 2600);
  assert.ok(sentenceBubbleMs('这'.repeat(50) + '。', 2600) <= 6000);
  assert.ok(sentenceBubbleMs('这'.repeat(50) + '。', 2600) > 2600);
  assert.ok(sentenceBubbleMs('好。', 500) >= 1200);
});
