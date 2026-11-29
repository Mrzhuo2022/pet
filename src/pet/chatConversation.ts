import { computed, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { listenChatEvents, type ChatEvent } from './chatStream';
import { applyProgress, finishTimeline, hydrateTimeline, type ChatTimeline, type ChatView } from './chatTimeline';

type UpdateEvent = Exclude<ChatEvent, { kind: 'start' }>;
interface Options {
  petId(): string;
  source: 'chat' | 'settings';
  visible?(): boolean;
  changed(): void;
}

export function createChatConversation(options: Options) {
  const sessionId = ref<number | null>(null);
  const sessions = ref<{ id: number; title: string; updatedAt: number }[]>([]);
  const timeline = ref<ChatTimeline>({ messages: [], cursor: 0 });
  const messages = computed(() => timeline.value.messages);
  const runId = ref<number | null>(null);
  const starting = ref(false);
  const loading = ref(false);
  const stopping = ref(false);
  const notice = ref<{ text: string; error: boolean } | null>(null);
  const busy = computed(() => loading.value || starting.value || runId.value !== null);
  let followsLatest = true;
  let selection = 0;
  let listRequest = 0;
  let observedRun: number | null = null;
  let pending: { events: UpdateEvent[] } | null = null;
  let ownSend: { petId: string; selection: number; started: boolean } | null = null;

  function notify(text: string, error = true): void {
    notice.value = { text, error };
  }

  async function refreshList(): Promise<void> {
    const id = ++listRequest;
    const petId = options.petId();
    if (!petId) {
      sessions.value = [];
      return;
    }
    try {
      const rows = await invoke<typeof sessions.value>('chat_list_sessions', { petId });
      if (id === listRequest && petId === options.petId()) sessions.value = rows;
    } catch {
      // The open transcript and the last loaded list remain usable.
    }
  }

  function receiveUpdate(event: UpdateEvent): void {
    if (event.sessionId !== sessionId.value || event.runId === null) return;
    if (event.kind === 'done' || event.kind === 'error') {
      if (event.runId !== observedRun) return;
      runId.value = null;
      stopping.value = false;
      observedRun = null;
      finishTimeline(messages.value);
      if (event.kind === 'error') notify(event.message);
      else if (event.cancelled) notify('已停止生成', false);
      options.changed();
      return;
    }
    if (event.runId !== runId.value || event.seq <= timeline.value.cursor) return;
    if (event.seq !== timeline.value.cursor + 1) {
      // A missed event can be recovered from the authoritative replay.
      void load(sessionId.value, event.runId);
      return;
    }
    applyProgress(timeline.value, event.runId, event);
    options.changed();
  }

  async function load(id: number | null, announcedRun: number | null = null): Promise<void> {
    const petId = options.petId();
    if (!petId) return;
    const request = { events: [] as UpdateEvent[] };
    pending = request;
    loading.value = true;
    try {
      const snapshot = await invoke<ChatView>('chat_view', { petId, sessionId: id });
      if (pending !== request || petId !== options.petId()) return;
      sessionId.value = snapshot.sessionId;
      timeline.value = hydrateTimeline(snapshot);
      runId.value = snapshot.run?.runId ?? null;
      observedRun = runId.value ?? announcedRun;
      starting.value = false;
      stopping.value = false;
      pending = null;
      for (const event of request.events) receive(event);
      options.changed();
    } catch (error) {
      if (pending === request) notify(String(error));
    } finally {
      if (pending === request) pending = null;
      if (!pending) loading.value = false;
    }
  }

  function reset(id: number | null = null): void {
    selection++;
    pending = null;
    followsLatest = false;
    sessionId.value = id;
    observedRun = null;
    runId.value = null;
    starting.value = false;
    loading.value = false;
    stopping.value = false;
    notice.value = null;
    timeline.value = { messages: [], cursor: 0 };
  }

  async function openLatest(): Promise<void> {
    reset();
    followsLatest = true;
    sessions.value = [];
    await Promise.all([load(null), refreshList()]);
  }

  async function openSession(id: number): Promise<void> {
    reset(id);
    await load(id);
  }

  function receive(event: ChatEvent): void {
    if (options.visible?.() === false || event.petId !== options.petId()) return;
    if (event.kind === 'start') {
      const own = event.source === options.source && ownSend?.petId === event.petId;
      const selectedSend = own && ownSend?.selection === selection;
      if (own && ownSend) ownSend.started = true;
      void refreshList();
      if (selectedSend || followsLatest || event.sessionId === sessionId.value) {
        notice.value = null;
        if (sessionId.value !== event.sessionId) timeline.value = { messages: [], cursor: 0 };
        sessionId.value = event.sessionId;
        runId.value = event.runId;
        observedRun = event.runId;
        void load(event.sessionId, event.runId);
      }
      return;
    }
    if (pending) pending.events.push(event);
    else receiveUpdate(event);
  }

  async function connect(): Promise<UnlistenFn[]> {
    const listeners = await listenChatEvents(receive);
    try {
      const unlisten = await listen<{ petId?: string | null; sessionId: number | null }>('chat-history-changed', ({ payload }) => {
        if (options.visible?.() === false || (payload.petId && payload.petId !== options.petId())) return;
        if (sessionId.value !== null && (payload.sessionId === null || payload.sessionId === sessionId.value)) {
          void openLatest();
        } else {
          void refreshList();
        }
      });
      return [...listeners, unlisten];
    } catch (error) {
      listeners.forEach((unlisten) => unlisten());
      throw error;
    }
  }

  async function send(text: string, resolvePersona: () => Promise<string | undefined>): Promise<boolean> {
    const petId = options.petId();
    if (!petId || !text || busy.value || ownSend) return false;
    const id = sessionId.value;
    const request = { petId, selection, started: false };
    ownSend = request;
    starting.value = true;
    notice.value = null;
    try {
      const persona = await resolvePersona();
      await invoke('chat_send', {
        args: { petId, sessionId: id, text, persona: persona ?? null, nowLocal: new Date().toLocaleString('zh-CN', { hour12: false }) },
      });
      if (selection === request.selection && options.petId() === petId && !request.started) {
        // The command returning also covers a window missing the start event.
        await load(id);
        void refreshList();
      }
      return true;
    } catch (error) {
      if (selection === request.selection && options.petId() === petId) notify(String(error));
      return false;
    } finally {
      ownSend = null;
      if (selection === request.selection) starting.value = false;
    }
  }

  async function stop(): Promise<void> {
    const id = runId.value;
    if (id === null || stopping.value) return;
    stopping.value = true;
    try {
      await invoke('chat_stop', { petId: options.petId(), runId: id });
    } catch (error) {
      if (runId.value === id) {
        stopping.value = false;
        notify(String(error));
      }
    }
  }

  return { sessionId, sessions, messages, runId, starting, loading, stopping, busy, notice,
    connect, reset, refreshList, openLatest, openSession, send, stop, notify };
}
