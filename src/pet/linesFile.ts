/**
 * 台词纯文本包（参考 BUG Clicker lines-file 的分享格式，节名中文化）：
 * 方便在贴吧/群聊直接发帖分享的极简格式——节标题 + 一行一条台词。
 *
 * # 桌宠台词包 · 千宝宝
 * [点击台词]
 * 妈妈
 * 阿一古
 * [待机闲聊]
 * 哦哦
 * [闹钟响起]
 * 到点了！
 *
 * - `#` 开头为注释；台词内换行写成 `\n`（导出时转义回来）
 * - `{样式名} 台词` 的样式前缀可以解析（本应用暂不使用样式，导入时静默剥离）
 * - 提醒台词节：闹钟响起/闹钟确认/吃药提醒/吃药确认/喝水提醒/喝水确认/待办提醒/待办确认
 * 纯函数零依赖（node --test 可加载）。
 */
import type { RemindKind, RemindLinePool } from './reminders';

export const LINES_FILE_MAGIC = '# 桌宠台词包';

/** 节名别名 → 语义键（小写匹配） */
const SECTION_ALIASES: Record<string, string> = {
  点击台词: 'click',
  点击: 'click',
  lines: 'click',
  click: 'click',
  clicktexts: 'click',
  台词: 'click',
  待机闲聊: 'idle',
  待机: 'idle',
  闲聊: 'idle',
  idle: 'idle',
  idlelines: 'idle',
  自言自语: 'idle',
  闹钟响起: 'alarm:before',
  闹钟确认: 'alarm:after',
  吃药提醒: 'pill:before',
  吃药确认: 'pill:after',
  喝水提醒: 'water:before',
  喝水确认: 'water:after',
  待办提醒: 'todo:before',
  待办确认: 'todo:after',
};

const REMIND_KEYS: Record<string, { kind: RemindKind; part: 'before' | 'after' }> = {
  'alarm:before': { kind: 'alarm', part: 'before' },
  'alarm:after': { kind: 'alarm', part: 'after' },
  'pill:before': { kind: 'pill', part: 'before' },
  'pill:after': { kind: 'pill', part: 'after' },
  'water:before': { kind: 'water', part: 'before' },
  'water:after': { kind: 'water', part: 'after' },
  'todo:before': { kind: 'todo', part: 'before' },
  'todo:after': { kind: 'todo', part: 'after' },
};

export interface ParsedLines {
  click: string[];
  idle: string[];
  remind: Partial<Record<RemindKind, RemindLinePool>>;
}

const cleanLine = (raw: string): string =>
  raw
    .replace(/^\s*\{[^}]*\}\s*/, '') // {样式名} 前缀剥离（样式暂不支持）
    // 与 escapeLine 对称：\n → 真换行；\\ \[ \# \/ 还原为字面字符
    .replace(/\\(.)/g, (_, ch: string) => (ch === 'n' ? '\n' : ch))
    .trimEnd();

/** 解析台词包文本（宽松：未知节忽略、空行跳过、坏行不炸） */
export function parseLinesText(text: string): ParsedLines {
  const out: ParsedLines = { click: [], idle: [], remind: {} };
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = /^\[(.+?)\]$/.exec(line);
    if (heading) {
      const key = SECTION_ALIASES[heading[1]!.trim().toLowerCase()];
      section = key ?? '';
      continue;
    }
    if (line.startsWith('#') || line.startsWith('//')) continue;
    if (!section) continue;
    const v = cleanLine(line);
    if (!v) continue;
    if (section === 'click') out.click.push(v);
    else if (section === 'idle') out.idle.push(v);
    else {
      const rk = REMIND_KEYS[section];
      if (rk) {
        const pool = (out.remind[rk.kind] ??= {});
        const list = (pool[rk.part] ??= []);
        list.push(v);
      }
    }
  }
  return out;
}

/** 导出转义（与 cleanLine 对称）：反斜杠自身先转义，行首 [ # // 加前缀，
 *  否则导入时被误判为节标题/注释，含字面 \n 的台词也会被误转真换行 */
const escapeLine = (v: string): string =>
  v
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/^(\[|#|\/\/)/, '\\$1');

/** 序列化台词包（点击/闲聊 + 提醒 before/after 全量） */
export function serializeLines(spec: {
  name?: string;
  click?: string[];
  idle?: string[];
  remind?: Partial<Record<RemindKind, RemindLinePool>>;
}): string {
  const out: string[] = [`# ${LINES_FILE_MAGIC.slice(2)}${spec.name ? ` · ${spec.name}` : ''}`, '# 每行一条台词；# 开头为注释'];
  if (spec.click?.length) {
    out.push('', '[点击台词]', ...spec.click.map(escapeLine));
  }
  if (spec.idle?.length) {
    out.push('', '[待机闲聊]', ...spec.idle.map(escapeLine));
  }
  const names: Record<RemindKind, string> = { alarm: '闹钟', pill: '吃药', water: '喝水', todo: '待办' };
  for (const kind of ['alarm', 'pill', 'water', 'todo'] as RemindKind[]) {
    const pool = spec.remind?.[kind];
    // 闹钟的"出现"叫响起，其余叫提醒（与解析别名表一致）
    const beforeLabel = kind === 'alarm' ? '响起' : '提醒';
    if (pool?.before?.length) out.push('', `[${names[kind]}${beforeLabel}]`, ...pool.before.map(escapeLine));
    if (pool?.after?.length) out.push('', `[${names[kind]}确认]`, ...pool.after.map(escapeLine));
  }
  out.push('');
  return out.join('\n');
}

/**
 * 解码台词文件字节：UTF-8 优先；出现 U+FFFD（替换符）时回退 GBK——
 * 社区分享的 txt 有相当一部分是 Windows 记事本 GBK 保存的。
 */
export function decodeLinesBytes(bytes: Uint8Array): string {
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (!utf8.includes('\uFFFD')) return utf8.replace(/^\ufeff/, '');
  try {
    return new TextDecoder('gbk').decode(bytes).replace(/^\ufeff/, '');
  } catch {
    return utf8.replace(/^\ufeff/, '');
  }
}
