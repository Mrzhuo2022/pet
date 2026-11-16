/**
 * 窗口内单例语音闸：桌宠所有出声路径统一互斥 —— 同时只允许一条语音。
 * - 动作语音：渲染库的 SoundManager 播放，本闸在每次新动作前 destroy 清场；
 * - 点击音效等自带音频：经 play() 走同一把锁。
 * 跨窗口（多只桌宠 / 设置窗口编辑器试播）的互斥由 'voice-start' 事件仲裁，
 * 不在本模块内（避免渲染引擎层耦合 Tauri API）。
 *
 * 注意：cubism4 模块在【模块求值期】就检查 window.Live2DCubismCore（缺了直接 throw），
 * 绝不能在这里静态 import——voiceBus 位于 PetApp 的静态依赖图里，会把 cubism4
 * 拖进桌宠窗口的启动路径（曾导致 PetApp chunk 整体加载失败、桌宠全空白）。
 * SoundManager 改由 live2d 引擎 load 成功后经 bindCubism4Sound() 注入；
 * 未注入（引擎未就绪 / sprite 皮肤 / node 测试）时各方法安全降级。
 */
type Cubism4Module = typeof import('pixi-live2d-display/cubism4');
let soundManager: Cubism4Module['SoundManager'] | null = null;
/** 引擎未就绪期间暂存的音量（bind 时一次性应用） */
let pendingVolume = 0.6;

/** live2d 引擎 load 成功后调用：注入 SoundManager 并应用暂存音量 */
export function bindCubism4Sound(mod: Cubism4Module): void {
  soundManager = mod.SoundManager;
  soundManager.volume = pendingVolume;
}

/** 同步动作语音音量（PetApp 设置变化时调用；引擎未就绪则暂存） */
export function setSoundVolume(v: number): void {
  pendingVolume = v;
  if (soundManager) soundManager.volume = v;
}

class VoiceBus {
  private current: HTMLAudioElement | null = null;

  /** 本窗口是否有声音在播/在加载（待机闲聊避让用） */
  get busy(): boolean {
    return this.current !== null || (soundManager?.audios.length ?? 0) > 0;
  }

  /** 播放一条音频（clickSounds 等）：先停掉本窗口所有声音 */
  play(url: string, volume: number): void {
    this.stopAll();
    const a = new Audio(url);
    a.volume = Math.min(1, Math.max(0, volume));
    const done = () => {
      if (this.current === a) this.current = null;
    };
    a.addEventListener('ended', done);
    a.addEventListener('error', done);
    this.current = a;
    void a.play().catch(() => {});
  }

  /**
   * 登记一条外部持有的音频（TTS 朗读）：互斥与 play() 相同，但元素由调用方
   * 创建并自行 play——口型频谱分析需要把元素接进 AudioContext（createMediaElementSource）。
   */
  playElement(el: HTMLAudioElement): void {
    this.stopAll();
    const done = () => {
      if (this.current === el) this.current = null;
    };
    el.addEventListener('ended', done);
    el.addEventListener('error', done);
    this.current = el;
  }

  /** 停掉本窗口一切声音：自带音频 + 渲染库里还在播/还在加载的动作语音 */
  stopAll(): void {
    if (this.current) {
      this.current.pause();
      this.current.removeAttribute('src');
      this.current = null;
    }
    soundManager?.destroy();
  }
}

export const voiceBus = new VoiceBus();
