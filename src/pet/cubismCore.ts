/**
 * Cubism Core 按需注入：只有真正渲染 Live2D 的场景（桌宠 / 编辑器预览 / 封面生成）
 * 才加载 vendor 的 live2dcubismcore.min.js，气泡/右键菜单/聊天等小窗口不再白背一份运行时。
 * （原先在 index.html 无条件加载，所有窗口都要付出这份解析/内存成本。）
 */
let corePromise: Promise<void> | null = null;

/** 确保 window.Live2DCubismCore 就绪；重复调用共享同一次加载 */
export function ensureCubismCore(): Promise<void> {
  if ((window as { Live2DCubismCore?: unknown }).Live2DCubismCore) return Promise.resolve();
  corePromise ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/live2dcubismcore/live2dcubismcore.min.js';
    s.onload = () => resolve();
    s.onerror = () => {
      corePromise = null; // 失败允许下次重试
      reject(new Error('Cubism Core 加载失败'));
    };
    document.head.appendChild(s);
  });
  return corePromise;
}
