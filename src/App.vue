<script setup lang="ts">
// 同一前端入口服务多个窗口：桌宠 / 设置 / 聊天 / 桌宠输入条 / 气泡 / 右键菜单，按 label 分流。
// 大组件全部异步加载：各窗口只拉自己需要的代码——
// 桌宠窗 = PIXI+Live2D（PetApp chunk）；设置窗 = SettingsApp chunk（编辑器再懒一层）；
// 气泡/右键菜单/输入条 = 只有公共底座（Vue + 少量工具），不碰任何重依赖。
import { defineAsyncComponent, onMounted, onUnmounted } from 'vue';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { loadSettings, type UiTheme } from './pet/petpack';
import { initUiThemeCached, setUiTheme } from './ui/applyTheme';
import BubbleApp from './BubbleApp.vue';
import CtxMenuApp from './CtxMenuApp.vue';
import PetInputApp from './PetInputApp.vue';

const PetApp = defineAsyncComponent(() => import('./PetApp.vue'));
const SettingsApp = defineAsyncComponent(() => import('./SettingsApp.vue'));
const ChatApp = defineAsyncComponent(() => import('./ChatApp.vue'));
const ReminderApp = defineAsyncComponent(() => import('./ReminderApp.vue'));
const TaskResultApp = defineAsyncComponent(() => import('./TaskResultApp.vue'));

const label = getCurrentWindow().label;
const views = new Map([
  ['settings', SettingsApp], ['chat', ChatApp], ['bubble', BubbleApp],
  ['ctxmenu', CtxMenuApp], ['petinput', PetInputApp], ['reminder', ReminderApp],
  ['task-result', TaskResultApp],
]);
const view = views.get(label) ?? PetApp;

// ---------- 界面主题（全窗口统一，挂公共根上各窗口零接线） ----------
let unlistenTheme: (() => void) | null = null;
onMounted(async () => {
  initUiThemeCached(); // 同步预上色（缓存档位），settings 异步确认前不闪白
  try {
    setUiTheme((await loadSettings()).uiTheme);
  } catch {
    /* 浏览器预览等拿不到设置：保持缓存/浅色默认 */
  }
  try {
    unlistenTheme = await listen<{ uiTheme?: UiTheme }>('global-prefs-changed', (e) => {
      if (e.payload.uiTheme) setUiTheme(e.payload.uiTheme);
    });
  } catch {
    /* 忽略 */
  }
});
onUnmounted(() => unlistenTheme?.());
</script>

<template>
  <component :is="view" />
</template>
