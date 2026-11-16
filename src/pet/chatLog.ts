/**
 * 对话链中的工具日志解析（Rust 落库的工具轮以 role=system + JSON 承载，
 * 两个消费方：ChatApp 历史加载 / 设置页对话记录视图）。
 * 纯函数，无运行时 import（node --test strip-only 约束）。
 */

export interface ToolLogCall {
  name: string;
  /** 参数 JSON 文本（原样展示） */
  args: string;
  result: string;
  /** 执行成败（旧版本落库没有该字段 → 默认 true） */
  ok?: boolean;
}

export interface ToolLog {
  calls: ToolLogCall[];
}

/** 尝试把一条消息内容解析为工具日志；非工具日志返回 null。
 *  注意不能按 {"type":"tools" 前缀判断：serde_json 默认按字母序输出键，
 *  落库的实际是 {"calls":…,"type":"tools"}——必须 parse 后看 type 字段 */
export function parseToolLog(content: string): ToolLog | null {
  const s = content.trim();
  if (!s.startsWith('{') || !s.includes('"tools"')) return null;
  try {
    const v = JSON.parse(s) as { type?: string; calls?: unknown };
    if (v.type !== 'tools' || !Array.isArray(v.calls)) return null;
    const calls: ToolLogCall[] = [];
    for (const c of v.calls) {
      const item = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
      calls.push({
        name: typeof item.name === 'string' ? item.name : '?',
        args: typeof item.args === 'string' ? item.args : JSON.stringify(item.args ?? {}),
        result: typeof item.result === 'string' ? item.result : '',
        ok: typeof item.ok === 'boolean' ? item.ok : undefined,
      });
    }
    return { calls };
  } catch {
    return null;
  }
}

/** 工具名 → 展示标签（中文名） */
export function toolLabel(name: string): string {
  switch (name) {
    case 'play_motion': return '播放动作';
    case 'set_outfit': return '换装';
    case 'add_todo': return '新建待办';
    case 'create_alarm': return '设置提醒';
    case 'list_reminders': return '查看提醒';
    case 'read_clipboard': return '读取剪贴板';
    case 'write_clipboard': return '复制到剪贴板';
    case 'open_url': return '打开网页';
    case 'web_fetch': return '抓取网页';
    case 'dispatch_task': return '派发任务';
    case 'check_tasks': return '查询任务';
    default: return name;
  }
}

/** 截断一句摘要文本 */
function brief(s: string, max = 40): string {
  const t = s.trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 工具参数 JSON 文本 → 一句话摘要（卡片头展示；解析失败返回原文截断） */
export function toolArgsSummary(name: string, args: string): string {
  try {
    const v = JSON.parse(args) as Record<string, unknown>;
    if (name === 'play_motion' && typeof v.action === 'string') return String(v.action);
    if (name === 'set_outfit' && v.index !== undefined) return `服装 ${String(v.index)}`;
    if (name === 'add_todo' && typeof v.text === 'string') return brief(v.text, 24);
    if (name === 'create_alarm') {
      const kind = v.kind === 'daily' ? '每天' : '稍后';
      const when = v.kind === 'daily'
        ? String(v.time ?? '')
        : v.repeat ? `每 ${String(v.afterMin ?? 10)} 分钟` : `${String(v.afterMin ?? 10)} 分钟后`;
      const memo = typeof v.memo === 'string' && v.memo ? `：${brief(v.memo, 20)}` : '';
      return `${kind} ${when}${memo}`;
    }
    if (name === 'dispatch_task' && typeof v.prompt === 'string') return brief(v.prompt);
    if ((name === 'open_url' || name === 'web_fetch') && typeof v.url === 'string') return brief(v.url, 48);
    if (name === 'write_clipboard' && typeof v.text === 'string') return brief(v.text, 24);
    if (name === 'check_tasks' || name === 'list_reminders' || name === 'read_clipboard') return '';
    const keys = Object.keys(v);
    return keys.length ? keys.map((k) => `${k}=${String(v[k])}`).join(' ') : '无参数';
  } catch {
    return args.slice(0, 40) || '无参数';
  }
}
