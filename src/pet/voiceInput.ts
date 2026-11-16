/**
 * 语音输入（共享）：录音 → ASR → 文本回调。
 * 两个窗口共用：聊天窗麦克风按钮 / 桌宠对话钮麦克风。
 * 引擎二选一（getEngine 注入，避免本模块耦合设置加载）：
 * - cloud：OpenAI 兼容 /audio/transcriptions（webm 上传）
 * - local：SenseVoiceSmall int8 离线（优先 WAV 16k 录音，录音不出机器）
 * 状态（recording/busy）为 Ref，UI 直接绑定。
 */
import { ref, type Ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import type { AsrEngine } from './petpack';

export interface VoiceInput {
  recording: Ref<boolean>;
  busy: Ref<boolean>;
  /** 点按切换：开始录音 / 结束并识别 */
  toggle: () => Promise<void>;
  /** 外部强制取消：停录音器与麦克风、丢弃已录数据（不识别不发送）。
   *  失焦隐藏/重新唤出时调用，避免麦克风后台常开、积压录音下次被整段发送 */
  stop: () => void;
}

export type { AsrEngine };

function bufToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** 太短的录音直接忽略的阈值（字节）：环境底噪通常不足 1KB */
const MIN_BYTES = 1200;

export function createVoiceInput(
  getEngine: () => AsrEngine,
  onText: (text: string) => void,
  onError: (msg: string) => void,
): VoiceInput {
  const recording = ref(false);
  const busy = ref(false);
  let micStream: MediaStream | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let audioChunks: Blob[] = [];
  /** 启动在途占位：getUserMedia await 期间挡住第二次点击（否则两路流，第一路成孤儿）。
   *  外部 stop() 会把它置回 false，让 await 后的启动路径自行放弃并释放流 */
  let starting = false;

  async function transcribe(blob: Blob): Promise<void> {
    busy.value = true;
    try {
      const buf = await blob.arrayBuffer();
      const b64 = bufToBase64(buf);
      const text =
        getEngine() === 'local'
          ? await invoke<{ text: string }>('asr_local_transcribe', { audioBase64: b64 }).then((r) => r.text)
          : await invoke<{ text: string }>('asr_transcribe', {
              audioBase64: b64,
              mime: blob.type || 'audio/webm',
            }).then((r) => r.text);
      onText(text);
    } catch (e) {
      onError(`语音识别失败：${e}`);
    } finally {
      busy.value = false;
    }
  }

  async function toggle(): Promise<void> {
    if (busy.value || starting) return;
    if (recording.value) {
      mediaRecorder?.stop(); // onstop 内走识别
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      onError('这个环境不支持麦克风录音');
      return;
    }
    // 本地引擎优先 WAV 16k（Rust 端免 opus 解码）；云端任意格式都行
    const wantWav = getEngine() === 'local' && MediaRecorder.isTypeSupported('audio/wav');
    const mime = wantWav ? 'audio/wav' : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
    starting = true; // await 前置占位：挡住双击竞态
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: wantWav ? ({ sampleRate: 16000 } as MediaTrackConstraints) : true,
      });
      // await 期间被外部 stop()（失焦隐藏）：放弃本次启动，释放刚拿到的流
      if (!starting) {
        micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
        return;
      }
      mediaRecorder = mime
        ? new MediaRecorder(micStream, { mimeType: mime, ...(wantWav ? { audioBitsPerSecond: 256_000 } : {}) })
        : new MediaRecorder(micStream);
      audioChunks = [];
      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunks.push(e.data);
      };
      mediaRecorder.onstop = () => {
        micStream?.getTracks().forEach((t) => t.stop());
        micStream = null;
        recording.value = false;
        const blob = new Blob(audioChunks, { type: mediaRecorder?.mimeType || 'audio/webm' });
        if (blob.size < MIN_BYTES) {
          onError('录音太短了，再说一次？');
          return;
        }
        void transcribe(blob);
      };
      mediaRecorder.start();
      recording.value = true;
    } catch {
      micStream?.getTracks().forEach((t) => t.stop());
      micStream = null;
      mediaRecorder = null;
      onError('麦克风不可用或未授权');
    } finally {
      starting = false;
    }
  }

  /** 外部强制取消录音：停录音器（摘掉 onstop 不走识别）、停麦克风、丢弃积压数据、复位状态 */
  function stop(): void {
    starting = false; // 启动在途时让 await 后的路径自行放弃
    const rec = mediaRecorder;
    const stream = micStream;
    mediaRecorder = null;
    micStream = null;
    audioChunks = [];
    recording.value = false;
    if (rec) {
      rec.onstop = null;
      rec.ondataavailable = null;
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch {
        /* 已停止 */
      }
    }
    stream?.getTracks().forEach((t) => t.stop());
  }

  return { recording, busy, toggle, stop };
}
