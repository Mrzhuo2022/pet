/*
 * 深色模式预上色（先于首帧执行）。
 * 读上次档位缓存；档位本身随后由 applyTheme.ts 按设置确认并回写缓存。
 * 缓存缺失时按系统深色偏好判断。
 *
 * 独立成 public 下的小脚本而不是 index.html 内联：配合 CSP 的 script-src 'self'，
 * 内联脚本会被拦掉。
 */
(function () {
  try {
    var t = localStorage.getItem('pet.ui.theme');
    if (t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)) {
      document.documentElement.dataset.theme = 'dark';
    }
  } catch (e) {
    /* 忽略 */
  }
})();
