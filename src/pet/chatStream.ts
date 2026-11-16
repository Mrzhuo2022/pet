/**
 * 聊天事件流（chat-start / delta / tool-start / tool / done / error）的统一订阅。
 *
 * ChatApp（独立聊天窗）和 SettingsApp（对话记录页）共用这一份「过滤 + 分派」。
 * 之前两处各写一套消费逻辑：设置页那份缺 chat-tool-start、缺取消态、也没有
 * 「调用中 → 收口」的卡片状态机，协议一改就分叉。视图只维护自己的数据模型，
 * 事件语义统一在这里定义。
 *
 * 过滤规则：
 * - start：按桌宠过滤；视图已打开其它会话时只接受同一会话的 start
 * - delta / toolStart / tool：桌宠、会话、runId 都必须匹配
 * - done / error：按桌宠过滤，runId 非空时要求匹配；runId 为空的 error 是发送前校验失败
 *   （如 busy/no-api-key），必须送达视图
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface ChatStartPayload {
  petId: string;
  sessionId: number;
  /** 本次生成的唯一代次；用于丢弃停止后旧流残留的事件 */
  runId: number | null;
  userText: string;
}
export interface ChatDeltaPayload {
  petId: string;
  sessionId: number;
  runId: number | null;
  delta: string;
  seq: number;
}
export interface ChatToolStartPayload {
  petId: string;
  sessionId: number;
  runId: number | null;
  idx: number;
  name: string;
  args: string;
}
export interface ChatToolPayload extends ChatToolStartPayload {
  result: string;
  ok: boolean;
}
export interface ChatDonePayload {
  petId: string;
  sessionId: number;
  runId: number | null;
  content: string;
  cancelled: boolean;
}
export interface ChatErrorPayload {
  petId: string;
  sessionId: number | null;
  runId: number | null;
  code: string;
  message: string;
}

export interface ChatStreamHandlers {
  /** 本轮新建/复用了会话：视图接管 sessionId 与 runId */
  start(sessionId: number, runId: number | null): void;
  delta(sessionId: number, delta: string): void;
  /** 工具开始调用：视图插入一张「调用中」卡片 */
  toolStart(p: ChatToolStartPayload): void;
  /** 工具返回：视图按 idx 把卡片收口 */
  tool(p: ChatToolPayload): void;
  done(p: ChatDonePayload): void;
  error(p: ChatErrorPayload): void;
}

export interface ChatStreamScope {
  /** 当前视图绑定的桌宠 */
  petId(): string;
  /** 当前视图绑定的会话（null = 还没有会话） */
  sessionId(): number | null;
  /** 当前视图正在消费的生成代次（null = 尚未收到 start） */
  runId(): number | null;
}

/**
 * 过滤规则：
 * - start：只按桌宠过滤；每次发送都会带新的 runId，视图据此接管 sessionId/runId
 * - delta / toolStart / tool：桌宠、会话、runId 都要匹配
 * - done / error：按桌宠过滤；runId 非空时还要求匹配（丢弃旧流残留）
 *   error 的 runId 为空 = 发送前校验失败（busy/no-api-key），必须送达视图
 */
export function subscribeChatStream(
  scope: ChatStreamScope,
  handlers: ChatStreamHandlers,
): Promise<UnlistenFn[]> {
  const isPet = (petId: string): boolean => petId === scope.petId();
  const isSession = (petId: string, sessionId: number): boolean =>
    isPet(petId) && sessionId === scope.sessionId();
  const isRun = (runId: number | null): boolean => runId === null || runId === scope.runId();

  return Promise.all([
    listen<ChatStartPayload>('chat-start', (e) => {
      if (!isPet(e.payload.petId)) return;
      // 已打开某个会话时，只接受同一会话的 start；避免另一个窗口开新聊天把本视图踢走
      const current = scope.sessionId();
      if (current !== null && e.payload.sessionId !== current) return;
      handlers.start(e.payload.sessionId, e.payload.runId);
    }),
    listen<ChatDeltaPayload>('chat-delta', (e) => {
      if (!isSession(e.payload.petId, e.payload.sessionId) || !isRun(e.payload.runId)) return;
      handlers.delta(e.payload.sessionId, e.payload.delta);
    }),
    listen<ChatToolStartPayload>('chat-tool-start', (e) => {
      if (!isSession(e.payload.petId, e.payload.sessionId) || !isRun(e.payload.runId)) return;
      handlers.toolStart(e.payload);
    }),
    listen<ChatToolPayload>('chat-tool', (e) => {
      if (!isSession(e.payload.petId, e.payload.sessionId) || !isRun(e.payload.runId)) return;
      handlers.tool(e.payload);
    }),
    listen<ChatDonePayload>('chat-done', (e) => {
      if (!isPet(e.payload.petId) || !isRun(e.payload.runId)) return;
      handlers.done(e.payload);
    }),
    listen<ChatErrorPayload>('chat-error', (e) => {
      if (!isPet(e.payload.petId) || !isRun(e.payload.runId)) return;
      handlers.error(e.payload);
    }),
  ]);
}
