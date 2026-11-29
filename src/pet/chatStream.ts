/**
 * 聊天事件流（chat-start / delta / tool-start / tool / done / error）的统一订阅。
 *
 * 聊天窗和记录页由 chatConversation 共享会话状态。桌宠气泡使用轻量的事件过滤。
 *
 * 过滤规则（acceptStreamEvent，纯函数，单测覆盖）：
 * - start：按桌宠过滤；视图已打开其它会话时只接受同一会话的 start（避免另一个窗口
 *   开新聊天把本视图踢走）。例外是本视图自己刚发出、还在等 start 的那条消息：它带的
 *   sessionId 可能已被删除/清空，Rust 会自动新建会话并在 start 里回传新 id
 * - delta / toolStart / tool：桌宠、会话、runId 都必须匹配
 * - done：按桌宠过滤，runId 非空时要求匹配（丢弃旧流残留）
 * - error：runId 非空时同 done。runId 为空 = 发送前校验失败（busy / 未配置），
 *   没有代次可对，只送给「没有在途流」或「自己正在等 start」的视图——
 *   有在途流的视图收到它，是别的窗口发送失败的回执，不能当成当前流的错误去拆掉在途流
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface ChatStartPayload {
  petId: string;
  sessionId: number;
  /** 本次生成的唯一代次；用于丢弃停止后旧流残留的事件 */
  runId: number | null;
  userText: string;
  source: string;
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
  seq: number;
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

export type ChatProgress =
  | { kind: 'delta'; seq: number; delta: string }
  | { kind: 'toolStart'; seq: number; idx: number; name: string; args: string }
  | { kind: 'tool'; seq: number; idx: number; name: string; args: string; result: string; ok: boolean };

export type ChatEvent =
  | ({ kind: 'start' } & ChatStartPayload)
  | (ChatProgress & { petId: string; sessionId: number; runId: number | null })
  | ({ kind: 'done' } & ChatDonePayload)
  | ({ kind: 'error' } & ChatErrorPayload);

export function listenChatEvents(handle: (event: ChatEvent) => void): Promise<UnlistenFn[]> {
  return Promise.all([
    listen<ChatStartPayload>('chat-start', ({ payload }) => handle({ ...payload, kind: 'start' })),
    listen<ChatDeltaPayload>('chat-delta', ({ payload }) => handle({ ...payload, kind: 'delta' })),
    listen<ChatToolStartPayload>('chat-tool-start', ({ payload }) => handle({ ...payload, kind: 'toolStart' })),
    listen<ChatToolPayload>('chat-tool', ({ payload }) => handle({ ...payload, kind: 'tool' })),
    listen<ChatDonePayload>('chat-done', ({ payload }) => handle({ ...payload, kind: 'done' })),
    listen<ChatErrorPayload>('chat-error', ({ payload }) => handle({ ...payload, kind: 'error' })),
  ]);
}

export interface ChatStreamHandlers {
  /** 本轮新建/复用了会话：视图接管 sessionId 与 runId。不是本视图发起的（语音、输入条）
   *  也会走到这里——userText 用来补出用户气泡并进入流式态 */
  start(p: ChatStartPayload): void;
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
  /** 本视图刚发出一条消息、还没等到它的 start */
  awaitingStart(): boolean;
}

/** 过滤用的事件骨架（各事件只取判定需要的字段） */
export type StreamEvent =
  | { kind: 'start'; petId: string; sessionId: number }
  | { kind: 'delta' | 'toolStart' | 'tool'; petId: string; sessionId: number; runId: number | null }
  | { kind: 'done'; petId: string; runId: number | null }
  | { kind: 'error'; petId: string; runId: number | null };

export interface StreamScopeSnapshot {
  petId: string;
  sessionId: number | null;
  runId: number | null;
  awaitingStart: boolean;
}

/** 事件是否送达该视图（纯函数；规则见文件头） */
export function acceptStreamEvent(ev: StreamEvent, scope: StreamScopeSnapshot): boolean {
  if (ev.petId !== scope.petId) return false;
  switch (ev.kind) {
    case 'start':
      return scope.sessionId === null || ev.sessionId === scope.sessionId || scope.awaitingStart;
    case 'delta':
    case 'toolStart':
    case 'tool':
      return ev.sessionId === scope.sessionId && (ev.runId === null || ev.runId === scope.runId);
    case 'done':
      return ev.runId === null || ev.runId === scope.runId;
    case 'error':
      if (ev.runId === null) return scope.runId === null || scope.awaitingStart;
      return ev.runId === scope.runId;
  }
}

/** 订阅聊天事件流；返回全部 unlisten */
export function subscribeChatStream(
  scope: ChatStreamScope,
  handlers: ChatStreamHandlers,
): Promise<UnlistenFn[]> {
  const snapshot = (): StreamScopeSnapshot => ({
    petId: scope.petId(),
    sessionId: scope.sessionId(),
    runId: scope.runId(),
    awaitingStart: scope.awaitingStart(),
  });
  const accept = (ev: StreamEvent): boolean => acceptStreamEvent(ev, snapshot());

  return listenChatEvents((event) => {
    if (!accept(event)) return;
    switch (event.kind) {
      case 'start': handlers.start(event); break;
      case 'delta': handlers.delta(event.sessionId, event.delta); break;
      case 'toolStart': handlers.toolStart(event); break;
      case 'tool': handlers.tool(event); break;
      case 'done': handlers.done(event); break;
      case 'error': handlers.error(event); break;
    }
  });
}
