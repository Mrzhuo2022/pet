<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { PetStage } from '../pet/PetStage';
import type { PackEntry } from '../pet/petpack';
import type { SemanticAction } from '../pet/types';

const props = defineProps<{ pack: PackEntry }>();
const container = ref<HTMLElement | null>(null);
const phase = ref<'loading' | 'ready' | 'error'>('loading');
const actions = ref<{ id: SemanticAction; label: string }[]>([]);
const paused = ref(false);
let stage: PetStage | undefined;

const previewActions: { id: SemanticAction; label: string }[] = [
  { id: 'idle', label: '待机' },
  { id: 'click', label: '点击' },
  { id: 'sleep', label: '休眠' },
  { id: 'speaking', label: '说话' },
  { id: 'done', label: '完成任务' },
];

onMounted(async () => {
  if (!container.value) return;
  const preview = new PetStage();
  stage = preview;
  try {
    await preview.init(container.value);
    if (stage !== preview) return;
    await preview.loadPack(props.pack);
    if (stage !== preview) return;
    const animations = preview.packContext?.manifest.animations;
    actions.value = previewActions.filter(({ id }) => animations?.[id]);
    phase.value = 'ready';
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) togglePlayback();
  } catch {
    if (stage !== preview) return;
    preview.destroy();
    stage = undefined;
    phase.value = 'error';
  }
});

onBeforeUnmount(() => {
  stage?.destroy();
  stage = undefined;
});

function togglePlayback(): void {
  paused.value = !paused.value;
  stage?.setPaused(paused.value);
}

function play(action: SemanticAction): void {
  if (paused.value) togglePlayback();
  stage?.play(action, { oneShot: action !== 'idle' });
}
</script>

<template>
  <div class="skin-preview">
    <div ref="container" class="preview-canvas" aria-hidden="true"></div>
    <div class="preview-controls" aria-live="polite">
      <span v-if="phase === 'loading'">正在加载预览…</span>
      <span v-else-if="phase === 'error'">无法加载动作预览</span>
      <template v-else>
        <button v-for="action in actions" :key="action.id" class="ghost sm" @click="play(action.id)">{{ action.label }}</button>
        <button class="ghost sm" @click="togglePlayback">{{ paused ? '继续播放' : '暂停' }}</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.skin-preview { display: grid; gap: 8px; margin-bottom: 12px; }
.preview-canvas { position: relative; height: 170px; overflow: hidden; background: var(--panel-2); border-radius: 10px; }
.preview-canvas :deep(canvas) { display: block; }
.preview-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-height: 27px; color: var(--text-2); }
</style>
