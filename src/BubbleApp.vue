<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { babbleTimeline } from './pet/sfx';

const text = ref<string | null>(null);
/** 思考中形态：不显示文字，渲染跳动三点（chat-start 后首句到达前的反馈） */
const thinking = ref(false);
const theme = ref<'light' | 'dark'>('light');
const accent = ref<string | null>(null);
/** 打字机可见前缀（null = 非打字机模式，整句直出） */
const shown = ref<string | null>(null);

let unlisteners: UnlistenFn[] = [];
let readyTimer: number | null = null;
/** 打字机代次：新文本/隐藏立刻作废在途打字 */
let typeToken = 0;
let typeTimer: number | null = null;

function stopTyping(): void {
  typeToken += 1;
  if (typeTimer !== null) {
    window.clearInterval(typeTimer);
    typeTimer = null;
  }
  shown.value = null;
}

/** 打字机：按 babbleTimeline 的逐字时刻表追帧显示（与动森拟声同拍，声画同步） */
function startTyping(full: string): void {
  const token = ++typeToken;
  const { cps, starts } = babbleTimeline(full);
  shown.value = '';
  const startedAt = performance.now();
  const tick = (): void => {
    if (token !== typeToken) return;
    const elapsed = performance.now() - startedAt;
    let n = 0;
    while (n < cps.length && starts[n] <= elapsed) n += 1;
    shown.value = cps.slice(0, n).join('');
    if (n >= cps.length && typeTimer !== null) {
      window.clearInterval(typeTimer);
      typeTimer = null;
    }
  };
  tick();
  typeTimer = window.setInterval(tick, 45); // 45ms 轮询 + 按时刻追帧：不累积定时器漂移
}

const styleVars = computed(() => ({
  ...(accent.value ? { '--accent': accent.value } : {}),
}));

onMounted(async () => {
  unlisteners.push(
    await listen<{ text: string; thinking?: boolean; typewriter?: boolean; theme?: string; accent?: string }>('bubble-text', (e) => {
      text.value = e.payload.text;
      thinking.value = e.payload.thinking === true;
      theme.value = e.payload.theme === 'dark' ? 'dark' : 'light';
      accent.value = typeof e.payload.accent === 'string' && e.payload.accent ? e.payload.accent : null;
      stopTyping();
      if (!thinking.value && e.payload.typewriter === true && e.payload.text) {
        startTyping(e.payload.text);
      }
      // 收到文本后停止重发 ready
      if (readyTimer !== null) {
        window.clearInterval(readyTimer);
        readyTimer = null;
      }
    }),
    await listen('bubble-hide', () => {
      stopTyping();
      text.value = null;
      thinking.value = false;
    }),
  );
  // 通知主窗口就绪；启动早期主窗口监听器可能未就位，重发几次兜底
  await emit('bubble-ready');
  let tries = 0;
  readyTimer = window.setInterval(() => {
    tries += 1;
    if (tries > 5) {
      if (readyTimer !== null) window.clearInterval(readyTimer);
      readyTimer = null;
      return;
    }
    void emit('bubble-ready');
  }, 600);
});

onUnmounted(() => {
  if (readyTimer !== null) window.clearInterval(readyTimer);
  stopTyping();
  unlisteners.forEach((u) => u());
});
</script>

<template>
  <div class="bubble-layer">
    <Transition name="pop">
      <div
        v-if="thinking || text"
        :class="['bubble', theme === 'dark' ? 'bubble-dark' : 'bubble-light', { 'bubble-thinking': thinking }]"
        :style="styleVars"
      >
        <template v-if="thinking">
          <span class="tdot"></span><span class="tdot"></span><span class="tdot"></span>
        </template>
        <template v-else-if="shown !== null">
          <!-- 打字机：隐形全文占位撑住气泡尺寸，可见前缀逐字盖在上面（布局不跳） -->
          <span class="stack"><span class="ghost">{{ text }}</span><span class="typed">{{ shown }}</span></span>
        </template>
        <template v-else>{{ text }}</template>
      </div>
    </Transition>
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
}
</style>

<style scoped>
/* 气泡锚定窗口底部中央：窗口底边贴着桌宠头顶，尾巴指向桌宠 */
.bubble-layer {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding-bottom: 10px;
  box-sizing: border-box;
  pointer-events: none;
  user-select: none;
}

.bubble {
  --accent: rgba(20, 24, 32, 0.1);
  max-width: 92%;
  padding: 8px 13px;
  border-radius: 12px;
  font: 13px/1.5 'Segoe UI', 'Microsoft YaHei', sans-serif;
  text-align: center;
  white-space: normal;
  word-break: break-word;
  position: relative;
}

.bubble-light {
  background: rgba(255, 255, 255, 0.97);
  border: 1px solid var(--accent);
  color: #33383f;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
}

.bubble-dark {
  background: rgba(28, 31, 38, 0.96);
  border: 1px solid var(--accent);
  color: #e7eaf0;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32);
}

/* 打字机：全文隐形占位 + 可见前缀同格叠放，气泡尺寸全程稳定不跳 */
.stack {
  display: inline-grid;
}

.stack > span {
  grid-area: 1 / 1;
}

.ghost {
  visibility: hidden;
}

/* 可见前缀左对齐：逐字从左往右出（全文占位已撑定气泡宽度，终态即居中观感） */
.typed {
  text-align: left;
}

/* 思考中：三点跳动（发送后到首句到达前的过程反馈） */
.bubble-thinking {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 12px 15px;
}

.tdot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.4;
  animation: tdot 1.1s ease-in-out infinite;
}

.bubble-dark .tdot {
  opacity: 0.55;
}

.tdot:nth-child(2) {
  animation-delay: 0.16s;
}

.tdot:nth-child(3) {
  animation-delay: 0.32s;
}

@keyframes tdot {
  0%,
  60%,
  100% {
    transform: translateY(0);
    opacity: 0.4;
  }
  30% {
    transform: translateY(-4px);
    opacity: 1;
  }
}

.bubble::after {
  content: '';
  position: absolute;
  top: 100%;
  left: 50%;
  margin-left: -7px;
  border: 7px solid transparent;
}

.bubble-light::after {
  border-top-color: rgba(255, 255, 255, 0.97);
}

.bubble-dark::after {
  border-top-color: rgba(28, 31, 38, 0.96);
}



.pop-enter-active {
  transition: opacity 0.16s ease, transform 0.16s ease;
}

.pop-leave-active {
  transition: opacity 0.22s ease;
}

.pop-enter-from {
  opacity: 0;
  transform: translateY(8px) scale(0.92);
}

.pop-leave-to {
  opacity: 0;
}
</style>
