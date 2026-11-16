<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { settingsStore } from '../store';

const { notice, noticeUnread, markNoticeSeen } = settingsStore;

// 版本号跟着 tauri.conf.json / Cargo.toml 走，不再手写
const version = ref('0.1.0');
onMounted(async () => {
  try {
    version.value = await getVersion();
  } catch {
    /* 浏览器预览无后端 */
  }
});
</script>

<template>
      <section class="pane">
        <div v-if="notice" class="notice-card" :class="{ warn: notice.level === 'warn' }">
          <div class="nc-head">
            <b>{{ notice.title }}</b>
            <span class="nc-date">{{ notice.date }}</span>
            <button v-if="noticeUnread" class="ghost sm" @click="markNoticeSeen">知道了</button>
          </div>
          <ul v-if="notice.items.length">
            <li v-for="(it, i) in notice.items" :key="i">{{ it }}</li>
          </ul>
        </div>
        <h2>Pet 桌宠</h2>
        <p class="desc">v{{ version }} · 通用桌宠软件：Live2D / 精灵图皮肤 · AI 对话 · 提醒 · 语音交互</p>
        <ul class="credits">
          <li>框架：Tauri 2（MIT / Apache-2.0）· Vue 3（MIT）</li>
          <li>渲染：PixiJS 7（MIT）· <a href="https://github.com/guansss/pixi-live2d-display" @click.prevent="openUrl('https://github.com/guansss/pixi-live2d-display')">pixi-live2d-display</a>（MIT）</li>
          <li>离线语音识别：Sherpa-ONNX（Apache-2.0）· SenseVoice 模型</li>
          <li>AI：OpenAI 兼容 API（对话 / 工具调用 / TTS / 语音转文字），密钥存系统凭据管理器</li>
        </ul>
      </section>
</template>

