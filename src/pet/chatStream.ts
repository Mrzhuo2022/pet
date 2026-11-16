/**
 * 聊天事件流（chat-start / delta / tool-start / tool / done / error）的统一订阅。
 *
 * ChatApp（独立聊天窗）和 SettingsApp（对话记录页）共用这一份「过滤 + 分派」。
 * 之前两处各写一套消费逻辑：设置页那份缺 chat-tool-start、缺取消态、也没有
 * 「调用中 → 收口」的卡片状态机，协议一改就分叉。视图只维护自己的数据模型，
 * 事件语义统一在这里定义。
 *
 * 过滤规则（与原先两处实现等价）：
 * - start：桌宠匹配且当前还没有会话时才放行（视图据此接管 Rust 新建的 sessionId）
 * - delta / toolStart / tool：桌宠与会话都必须匹配
 * - done / error：只按桌宠过滤，sessionId 交给视图自己判断
 *   （done 需要先复位视图的 streaming 态，即使这一轮属于别的会话）
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface ChatStartPayload {
  petId: string;
  sessionId: number;
  userText: string;
}
export interface ChatDeltaPayload {
  petId: string;
  sessionId: number;
  delta: string;
  seq: number;
}
export interface ChatToolStartPayload {
  petId: string;
  sessionId: number;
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
  content: string;
  cancelled: boolean;
}
export interface ChatErrorPayload {
  petId: string;
  sessionId: number | null;
  code: string;
  message: string;
}

export interface ChatStreamHandlers {
  /** 本轮新建了会话：视图接管 sessionId */
  start(sessionId: number): void;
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
}

/** 注册一轮聊天事件监听，返回可用于 onUnmounted 注销的函数数组 */
export function subscribeChatStream(
  scope: ChatStreamScope,
  handlers: ChatStreamHandlers,
): Promise<UnlistenFn[]> {
  const isPet = (petId: string): boolean => petId === scope.petId();
  const isSession = (petId: string, sessionId: number): boolean =>
    isPet(petId) && sessionId === scope.sessionId();

  return Promise.all([
    listen<ChatStartPayload>('chat-start', (e) => {
      if (!isPet(e.payload.petId)) return;
      if (scope.sessionId() !== null) return;
      handlers.start(e.payload.sessionId);
    }),
    listen<ChatDeltaPayload>('chat-delta', (e) => {
      if (!isSession(e.payload.petId, e.payload.sessionId)) return;
      handlers.delta(e.payload.sessionId, e.payload.delta);
    }),
    listen<ChatToolStartPayload>('chat-tool-start', (e) => {
      if (!isSession(e.payload.petId, e.payload.sessionId)) return;
      handlers.toolStart(e.payload);
    }),
    listen<ChatToolPayload>('chat-tool', (e) => {
      if (!isSession(e.payload.petId, e.payload.sessionId)) return;
      handlers.tool(e.payload);
    }),
    listen<ChatDonePayload>('chat-done', (e) => {
      if (!isPet(e.payload.petId)) return;
      handlers.done(e.payload);
    }),
    listen<ChatErrorPayload>('chat-error', (e) => {
      if (!isPet(e.payload.petId)) return;
      handlers.error(e.payload);
    }),
  ]);
}
