<script setup lang="ts">
/**
 * 桌宠对话钮（主对话入口，Coopanion 悬停按钮形态）：
 * 双击桌宠 → 贴身弹出两个小按钮（打字 / 语音，弹性依次弹入）。
 * - 点「打字」→ 输入条从按钮后滑出（窗口同步拉宽，弹簧曲线）
 * - 点「语音」→ 直接开始录音，再点一下结束 → 识别文本自动发送（说完即发）
 * 发送后整窗收起；会话按桌宠接力（localStorage + chat-start 回填）。
 * 窗口随模式 resize（按钮 ~104×54 / 输入 340×54），展开动画由 CSS 完成
 * （先扩窗再动画内容，透明窗口视觉上等于窗口本身在展开）。
 */
import { computed, nextTick, onMounted, onUnmounted, shallowReactive, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { loadSettings, type AiPreset, type PetInfo } from './pet/petpack';
import { invalidatePersonaCache, resolvePersona } from './pet/chatPersona';
import { subscribeChatStream } from './pet/chatStream';
import { chatSetupIssue, type ChatSetup } from './pet/chatSetup';
import { createVoiceInput } from './pet/voiceInput';
import { IcKeyboard, IcMic, IcSend } from './ui/icons';

const win = (() => {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
})();

const pets = ref<PetInfo[]>([]);
const presets = ref<AiPreset[]>([]);
const petId = ref('');
const draft = ref('');
/** 语音识别引擎（设置里切换；local = SenseVoice 离线） */
const asrEngine = ref<'cloud' | 'local'>('cloud');
const setup = ref<ChatSetup | null>(null);
const chatIssue = computed(() => chatSetupIssue(setup.value, currentPet()?.chatEnabled ?? false));
const sendingByPet = shallowReactive(new Map<string, { text: string }>());
const sending = computed(() => sendingByPet.has(petId.value));
const drafts = new Map<string, string>();
/** 本地识别模型是否已下载 */
const localInstalled = ref(false);
/** 麦克风是否可用：云端 = LLM 已配置；本地 = 模型已下载 */
const asrUsable = computed(
  () => !chatIssue.value && (asrEngine.value === 'local' ? localInstalled.value : setup.value?.asrApiKeySet),
);
const mode = ref<'buttons' | 'input'>('buttons');
/** 展开动画开关：窗口 resize 完成后再置 true，行宽 CSS 过渡 104→340 */
const expanded = ref(false);
/** 每次 show 递增：作为行容器的 key，重放弹入动画 */
const popSeq = ref(0);
const inputEl = ref<HTMLInputElement | null>(null);
const unlisteners: UnlistenFn[] = [];
/** 错误提示（录音/识别失败闪现在占位提示里） */
const errorText = ref('');
let errorTimer: number | null = null;
let collapseTimer: number | null = null;

function flashError(msg: string): void {
  errorText.value = msg;
  if (errorTimer !== null) window.clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => {
    errorTimer = null;
    errorText.value = '';
  }, 2500);
}

const currentPet = () => pets.value.find((p) => p.id === petId.value) ?? null;

const voice = createVoiceInput(
  () => asrEngine.value,
  (text) => {
    draft.value = text;
    void submit(); // 说完即发
  },
  (msg) => flashError(msg),
);

function sessionKey(): string {
  return `petinput-session-${petId.value}`;
}

async function setMode(m: 'buttons' | 'input'): Promise<void> {
  mode.value = m;
  try {
    await invoke('set_pet_input_mode', { mode: m });
  } catch {
    /* 浏览器预览无后端 */
  }
}

/** 收起动画：行宽过渡回 104，过渡结束再缩窗口 */
function collapse(): void {
  if (collapseTimer !== null) window.clearTimeout(collapseTimer);
  expanded.value = false;
  collapseTimer = window.setTimeout(() => {
    collapseTimer = null;
    void setMode('buttons');
  }, 240);
}

async function expandInput(): Promise<void> {
  if (collapseTimer !== null) window.clearTimeout(collapseTimer);
  await setMode('input'); // 窗口先扩到 340（透明，无视觉跳变）
  void nextTick(() => {
    requestAnimationFrame(() => {
      expanded.value = true; // 触发行宽 104→340 弹簧过渡
    });
  });
  void nextTick(() => inputEl.value?.focus());
}

async function submit(): Promise<void> {
  const text = draft.value.trim();
  // await 前快照：解析人设期间输入条可能被重新唤出并指向另一只桌宠，
  // 发送目标不能跟着漂移（后端会拒绝跨桌宠的会话）
  const targetPetId = petId.value;
  const key = sessionKey();
  if (!text || !targetPetId || chatIssue.value || sending.value) return;
  const submission = { text };
  sendingByPet.set(targetPetId, submission);
  drafts.set(targetPetId, text);
  const sessionId = Number(localStorage.getItem(key)) || null;
  const nowLocal = new Date().toLocaleString('zh-CN', { hour12: false });
  try {
    const persona = await resolvePersona(currentPet(), presets.value);
    await invoke('chat_send', {
      args: { petId: targetPetId, sessionId, text, persona: persona ?? null, nowLocal },
    });
  } catch (e) {
    if (petId.value === targetPetId) flashError(`发送失败：${e}`);
  } finally {
    if (sendingByPet.get(targetPetId) === submission) sendingByPet.delete(targetPetId);
  }
}

async function openSetup(): Promise<void> {
  try {
    if (!chatSetupIssue(setup.value, true) && petId.value) {
      await invoke('open_pet_interaction', { petId: petId.value });
    } else {
      await invoke('open_settings_section', { section: 'ai' });
    }
  } catch (e) {
    flashError(`无法打开设置：${e}`);
  }
}

function selectInputPet(id: string): void {
  if (petId.value && draft.value.trim()) drafts.set(petId.value, draft.value);
  voice.stop();
  petId.value = id;
  draft.value = drafts.get(id) ?? '';
  errorText.value = '';
  expanded.value = false;
  mode.value = 'buttons';
  popSeq.value++;
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    void submit();
  } else if (e.key === 'Escape') {
    if (mode.value === 'input') void collapse();
    else void win?.hide();
  }
}

onMounted(async () => {
  try {
    const s = await loadSettings();
    pets.value = s.pets;
    presets.value = s.aiPresets;
    asrEngine.value = s.asrEngine;
  } catch {
    /* 浏览器预览 */
  }
  // 麦克风可用性：云端看 LLM 配置，本地看模型是否已下载
  try {
    setup.value = await invoke<ChatSetup>('get_llm_prefs');
  } catch {
    setup.value = { enabled: false, baseUrl: '', model: '', apiKeySet: false };
  }
  try {
    const st = await invoke<{ installed: boolean }>('asr_local_status');
    localInstalled.value = st.installed;
  } catch {
    /* 浏览器预览 */
  }
  unlisteners.push(
    // Rust 每次显示时广播目标桌宠（重置按钮态 + 重放弹入动画）
    await listen<{ petId: string }>('pet-input-show', (e) => selectInputPet(e.payload.petId)),
    // 接力会话 id（经 chatStream：聊天事件只从这一处订阅，桌宠窗/聊天窗/设置页同源）
    ...(await subscribeChatStream(
      { petId: () => petId.value, sessionId: () => null, runId: () => null, awaitingStart: () => false },
      {
        start: (p) => {
          localStorage.setItem(sessionKey(), String(p.sessionId));
          if (sendingByPet.get(p.petId)?.text !== p.userText) return;
          sendingByPet.delete(p.petId);
          drafts.delete(p.petId);
          if (draft.value.trim() === p.userText) {
            draft.value = '';
            void win?.hide();
          }
        },
        delta: () => {},
        toolStart: () => {},
        tool: () => {},
        done: () => {},
        error: (p) => {
          if (sendingByPet.has(p.petId)) flashError(p.message);
        },
      },
    )),
    // 桌宠/人设预设/识别引擎变更即时生效（persona 解析的输入；pets-changed 无 payload）
    await listen('pets-changed', () => {
      void (async () => {
        try {
          const s = await loadSettings();
          pets.value = s.pets;
          asrEngine.value = s.asrEngine;
        } catch {
          /* 忽略 */
        }
      })();
    }),
    await listen<{ asrEngine?: string }>('global-prefs-changed', (e) => {
      if (e.payload.asrEngine) asrEngine.value = e.payload.asrEngine === 'local' ? 'local' : 'cloud';
    }),
    // LLM 开关/key 变更影响云端识别可用性
    await listen<ChatSetup>('llm-prefs-changed', (e) => {
      setup.value = e.payload;
    }),
    // 本地模型下载/删除：麦克风即时出现/隐藏
    await listen<{ installed: boolean }>('asr-local-changed', (e) => {
      localInstalled.value = e.payload.installed;
    }),
    await listen<AiPreset[]>('ai-presets-changed', (e) => {
      presets.value = e.payload;
    }),
    // 皮肤包内容变更（编辑器保存）：清人设缓存，下一句就用新人设
    await listen<{ id: string }>('petpack-changed', (e) => {
      invalidatePersonaCache(e.payload.id);
    }),
  );
  if (!petId.value) {
    const pendingPet = await invoke<string | null>('current_pet_input').catch(() => null);
    if (pendingPet && !petId.value) selectInputPet(pendingPet);
  }
  // 失焦收起（点击别处 = 结束对话）
  if (win) {
    const p = win.onFocusChanged(({ payload }) => {
      if (!payload) {
        voice.stop(); // 失焦隐藏即停录音：麦克风不留后台常开、chunks 不再无限增长
        void win.hide();
      }
    });
    p.then((u) => unlisteners.push(u));
  }
});

onUnmounted(() => {
  voice.stop(); // 窗口销毁：确保麦克风释放
  unlisteners.forEach((u) => u());
  if (collapseTimer !== null) window.clearTimeout(collapseTimer);
});
</script>

<template>
  <div class="pinput" :class="mode" @keydown="onKeydown">
    <div class="row" :key="popSeq" :style="{ width: (mode === 'input' && expanded ? 340 : 104) + 'px' }">
      <button v-if="chatIssue && mode === 'buttons'" class="setup-btn" :title="errorText || chatIssue" @click="openSetup">对话设置</button>
      <button v-else-if="mode === 'buttons'" class="pi-btn pop" title="打字对话" @click="expandInput">
        <IcKeyboard :size="18" />
      </button>
      <button
        v-if="asrUsable"
        class="pi-btn mic"
        :class="{ rec: voice.recording.value }"
        :disabled="voice.busy.value"
        :title="voice.recording.value ? '再点一下结束并发送' : errorText || '按下说话（说完自动发送）'"
        @click="voice.toggle()"
      >
        <span v-if="voice.recording.value" class="rec-dot"></span>
        <IcMic v-else :size="18" />
      </button>
      <template v-if="mode === 'input'">
        <input
          v-show="expanded"
          ref="inputEl"
          v-model="draft"
          class="ipt"
          :class="{ bad: !!errorText }"
          type="text"
          :placeholder="petId ? '和它说点什么…（Enter 发送）' : '…'"
          :title="errorText || chatIssue || '消息'"
          aria-label="消息"
          spellcheck="false"
        />
        <button v-if="chatIssue" class="setup-btn" :title="chatIssue" @click="openSetup">去设置</button>
        <button v-else v-show="expanded" class="pi-btn send" :disabled="!draft.trim() || !petId || sending" :title="errorText || '发送'" @click="submit">
          <IcSend :size="16" />
        </button>
      </template>
    </div>
  </div>
</template>

<style>
.setup-btn { font: 13px var(--font-ui); color: var(--accent-ink); background: var(--accent); border: 0; border-radius: 10px; padding: 8px; cursor: pointer; }
.pinput {
  /* 主题 token 来自 src/ui/theme.css（:root 全窗口共享） */
  box-sizing: border-box;
  height: 100vh;
  display: flex;
  align-items: center;
  background: transparent;
  font-family: var(--font-ui);
  overflow: hidden; /* 行宽收放时裁掉超出部分（滑出/滑入观感） */
}

.pinput *,
.pinput *::before,
.pinput *::after {
  box-sizing: border-box;
}

/* 行容器：宽度弹簧过渡 = 窗口展开/收起动画本体；
   按钮态透明融入桌面，展开态浮出圆角面板 */
.pinput .row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 54px;
  padding: 4px;
  border-radius: 16px;
  overflow: hidden;
  transition: width 0.24s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.pinput.input .row {
  background: var(--bg-float);
  border: 1px solid var(--border);
  box-shadow: 0 6px 18px rgba(92, 68, 82, 0.18);
  transition:
    width 0.24s cubic-bezier(0.34, 1.56, 0.64, 1),
    background 0.18s ease;
}

/* 弹入（每次 show 重放）：整行缩放弹出 + 按钮依次跟进 */
.pinput .row.pop {
  animation: row-pop 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.pinput .row.pop .pi-btn {
  animation: btn-pop 0.32s cubic-bezier(0.34, 1.56, 0.64, 1) both;
}

.pinput .row.pop .pi-btn:nth-child(2) {
  animation-delay: 0.06s;
}

@keyframes row-pop {
  from {
    transform: scale(0.6) translateY(6px);
    opacity: 0;
  }
}

@keyframes btn-pop {
  from {
    transform: scale(0.4);
    opacity: 0;
  }
}

.ipt {
  flex: 1;
  min-width: 0;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
  font-size: 13.5px;
  outline: none;
  animation: ipt-in 0.2s ease both;
}

@keyframes ipt-in {
  from {
    opacity: 0;
    transform: translateX(-8px);
  }
}

.ipt:focus {
  border-color: var(--accent);
}

.ipt::placeholder {
  color: var(--text-4);
}

.ipt.bad {
  border-color: var(--danger-ink);
}

.pi-btn {
  flex: none;
  width: 42px;
  height: 42px;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--panel);
  color: var(--text-2);
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(92, 68, 82, 0.16);
  transition:
    transform 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.pi-btn:hover:not(:disabled) {
  color: var(--accent);
  border-color: var(--accent);
  transform: translateY(-2px);
  box-shadow: 0 7px 18px rgba(238, 133, 177, 0.3);
}

.pi-btn:active:not(:disabled) {
  transform: translateY(0) scale(0.94);
}

.pi-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.pi-btn.mic.rec {
  color: var(--danger-ink);
  border-color: var(--danger-ink);
  animation: pi-pulse 1s ease-in-out infinite;
}

.pi-btn.send {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
  animation: ipt-in 0.2s ease both;
}

.pi-btn.send:not(:disabled):hover {
  background: var(--accent);
  color: var(--accent-ink);
}

.rec-dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--danger);
  animation: pi-pulse 1s ease-in-out infinite;
}

@keyframes pi-pulse {
  50% {
    opacity: 0.45;
  }
}
</style>
