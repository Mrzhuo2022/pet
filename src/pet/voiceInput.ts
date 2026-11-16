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
    if (busy.value) return;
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
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: wantWav ? ({ sampleRate: 16000 } as MediaTrackConstraints) : true,
      });
    } catch {
      onError('麦克风不可用或未授权');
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
  }

  return { recording, busy, toggle };
}
