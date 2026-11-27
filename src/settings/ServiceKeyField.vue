<script setup lang="ts">
import { ref, watch } from 'vue';
import { settingsStore } from './store';

const props = defineProps<{
  service: 'asr' | 'tts';
  baseUrl: string;
  saved: boolean;
  disabled: boolean;
}>();

const draft = ref('');
watch(() => props.baseUrl, () => { draft.value = ''; });

async function save(): Promise<void> {
  const key = draft.value.trim();
  if (key && await settingsStore.setServiceKey(props.service, key)) draft.value = '';
}
</script>

<template>
  <div class="row sub" :class="{ off: disabled }">
    <div class="row-main">
      <b>{{ service === 'asr' ? '识别 API key' : '朗读 API key' }}</b>
      <span class="desc">同一服务来源共用凭据</span>
    </div>
    <div class="side">
      <input v-model="draft" class="txt" type="password" autocomplete="off"
        :aria-label="service === 'asr' ? '识别 API key' : '朗读 API key'"
        :placeholder="saved ? '已保存（输入新值覆盖）' : '粘贴此地址的 API key'"
        :disabled="disabled" @keydown.enter.prevent="save" />
      <button v-if="saved" class="ghost sm" :disabled="disabled"
        @click="settingsStore.setServiceKey(service, null)">清除</button>
      <button class="ghost sm" :disabled="disabled || !draft.trim()" @click="save">保存</button>
    </div>
  </div>
</template>
