import { parseToolLog } from './chatLog.ts';
import type { ChatProgress } from './chatStream.ts';

type Role = 'user' | 'assistant' | 'system';

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  streaming?: boolean;
  error?: boolean;
  tool?: {
    name: string;
    args: string;
    result: string;
    pending?: boolean;
    ok?: boolean;
    idx?: number;
    expand?: boolean;
  };
}

export interface ChatView {
  sessionId: number | null;
  messages: { id: number; role: Role; content: string }[];
  run: { runId: number; updates: ChatProgress[] } | null;
}

export interface ChatTimeline {
  messages: ChatMessage[];
  cursor: number;
}

function sealReply(messages: ChatMessage[]): void {
  const last = messages[messages.length - 1];
  if (last?.streaming) {
    if (last.content) last.streaming = false;
    else messages.pop();
  }
}

export function applyProgress(state: ChatTimeline, runId: number, update: ChatProgress): void {
  if (update.seq <= state.cursor) return;
  state.cursor = update.seq;
  const id = `run:${runId}:${update.seq}`;
  const messages = state.messages;
  if (update.kind === 'delta') {
    const last = messages[messages.length - 1];
    if (last?.streaming) last.content += update.delta;
    else messages.push({ id, role: 'assistant', content: update.delta, streaming: true });
    return;
  }
  sealReply(messages);
  const { idx, name, args } = update;
  if (update.kind === 'toolStart') {
    messages.push({ id, role: 'system', content: '', tool: { idx, name, args, result: '', pending: true } });
    return;
  }
  const pending = messages.find((message) => message.tool?.pending && message.tool.idx === idx)?.tool;
  const result = { name, args, result: update.result, ok: update.ok, pending: false };
  if (pending) Object.assign(pending, result);
  else messages.push({ id, role: 'system', content: '', tool: result });
}

export function hydrateTimeline(view: ChatView): ChatTimeline {
  const messages = view.messages.flatMap<ChatMessage>((row) => {
    const log = row.role === 'system' ? parseToolLog(row.content) : null;
    return log
      ? log.calls.map((tool, index) => ({ id: `db:${row.id}:${index}`, role: 'system', content: '', tool }))
      : [{ id: `db:${row.id}`, role: row.role, content: row.content }];
  });
  const timeline = { messages, cursor: 0 };
  if (view.run) {
    messages.push({ id: `run:${view.run.runId}:0`, role: 'assistant', content: '', streaming: true });
    for (const update of view.run.updates) applyProgress(timeline, view.run.runId, update);
  }
  return timeline;
}

export function finishTimeline(messages: ChatMessage[]): void {
  sealReply(messages);
  for (const message of messages) {
    if (message.tool?.pending) {
      Object.assign(message.tool, { pending: false, ok: false, result: '已中断' });
    }
  }
}
