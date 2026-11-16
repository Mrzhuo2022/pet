/**
 * 界面主题应用（全窗口统一）：设置里的三档（system/light/dark）落到
 * <html data-theme>，theme.css 的 :root[data-theme='dark'] 覆盖块随之生效。
 * App.vue 挂在每个窗口的根上：启动读一次设置 + 监听 global-prefs-changed 热更，
 * 各业务窗口无需各自处理。system 档跟随 WebView2 的 prefers-color-scheme
 * （Windows 深色模式），系统切换时实时响应。
 */
import type { UiTheme } from '../pet/petpack';

const THEME_KEY = 'pet.ui.theme';

let current: UiTheme = 'system';
let mq: MediaQueryList | null = null;

function ensureMq(): void {
  if (!mq) {
    mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
  }
}

function apply(): void {
  const dark = current === 'dark' || (current === 'system' && !!mq?.matches);
  if (dark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
}

/** 设置主题档位（system/light/dark）；回写缓存供 index.html 首帧预上色 */
export function setUiTheme(pref: UiTheme): void {
  current = pref;
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {
    /* 忽略 */
  }
  ensureMq();
  apply();
}

/**
 * 启动同步按缓存档位先上一次色（settings 异步确认前的空窗期）。
 * index.html 的内联脚本已做过同一件事，这里是 Vue 侧的一致性兜底。
 */
export function initUiThemeCached(): void {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') current = v;
  } catch {
    /* 忽略 */
  }
  ensureMq();
  apply();
}
