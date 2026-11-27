/**
 * 聊天气泡句流（阶段 3）：LLM 流式回复按句读切成完整句，
 * 桌宠头顶气泡逐句显示（全文事实源在聊天窗口，这里只做滑窗）。
 * 纯函数，无模块依赖（node --test 直接加载）。
 */

/** 句末分隔符：中英文句号/叹号/问号、分号、省略号（单换行不切——代码块会碎成 ``` 之类的怪句） */
const SEPARATORS = new Set(['。', '！', '？', '!', '?', '…', '；', ';', '.']);
/** 分隔符后紧跟的收尾字符（引号/括号）：并入当前句 */
const CLOSERS = new Set(['」', '』', '"', '"', '）', ')', '】']);

export interface SentenceFeed {
  /** 已完整的句子（可能多条：一个 delta 里含多句） */
  sentences: string[];
  /** 尚不完整的尾巴（留在缓冲区等下一个 delta） */
  rest: string;
}

/**
 * buf[i] 是否句末分隔符。夹在两个 ASCII 数字之间的句点是小数点（3.14 / 2026.11.27），
 * 不切句——与 sfx 停顿表（babblePauseMs）是同一条规则，气泡断句和语音停顿才对得上
 */
function isSeparatorAt(buf: string, i: number): boolean {
  const ch = buf[i]!;
  if (!SEPARATORS.has(ch)) return false;
  if (ch !== '.') return true;
  const prev = buf[i - 1];
  const next = buf[i + 1];
  return !(isAsciiDigit(prev) && isAsciiDigit(next));
}

function isAsciiDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

/**
 * 把累计缓冲切成完整句。调用方持有 rest，下一个 delta 追加后再喂。
 * 连续分隔符（如 ！！！）归入同一句；只含空白/分隔符的片段丢弃。
 */
export function feedSentenceBuffer(buf: string): SentenceFeed {
  const sentences: string[] = [];
  let start = 0;
  let i = 0;
  while (i < buf.length) {
    // 双换行 = 段落边界（markdown 段落/代码块整体成句）
    if (buf[i] === '\n' && buf[i + 1] === '\n') {
      const piece = buf.slice(start, i).trim();
      if (piece) sentences.push(piece);
      start = i + 2;
      i = start;
      continue;
    }
    if (isSeparatorAt(buf, i)) {
      let end = i + 1;
      while (end < buf.length && (CLOSERS.has(buf[end]!) || SEPARATORS.has(buf[end]!))) end++;
      const piece = buf.slice(start, end).trim();
      // 纯标点/空白片段（如孤立的句号）没有展示价值
      if ([...piece].some((ch) => !SEPARATORS.has(ch) && !CLOSERS.has(ch))) {
        sentences.push(piece);
      }
      start = end;
      i = end;
    } else {
      i++;
    }
  }
  return { sentences, rest: start === 0 ? buf : buf.slice(start) };
}

/** 每句气泡的建议显示时长（ms）：按字数线性，clamp 到 [1.2s, 6s] */
export function sentenceBubbleMs(sentence: string, baseMs: number): number {
  const chars = [...sentence].length;
  return Math.round(Math.max(1200, Math.min(6000, Math.max(baseMs, chars * 260))));
}
