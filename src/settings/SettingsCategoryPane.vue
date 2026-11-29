<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';

const props = defineProps<{
  title: string;
  description: string;
  categories: readonly { id: string; label: string }[];
  modelValue: string;
}>();

const emit = defineEmits<{ 'update:modelValue': [id: string] }>();
const tabs = ref<HTMLElement | null>(null);
const content = ref<HTMLElement | null>(null);

watch(() => props.modelValue, () => {
  if (content.value) content.value.scrollTop = 0;
}, { flush: 'post' });

async function moveCategory(event: KeyboardEvent, current: number): Promise<void> {
  const count = props.categories.length;
  let next: number;
  switch (event.key) {
    case 'ArrowLeft': next = (current - 1 + count) % count; break;
    case 'ArrowRight': next = (current + 1) % count; break;
    case 'Home': next = 0; break;
    case 'End': next = count - 1; break;
    default: return;
  }
  event.preventDefault();
  emit('update:modelValue', props.categories[next].id);
  await nextTick();
  tabs.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
}
</script>

<template>
  <section class="categorized-settings" :aria-label="title">
    <header class="category-header">
      <div class="pane-head">
        <div class="pane-title">
          <h1 class="category-title">{{ title }}</h1>
          <span class="desc">{{ description }}</span>
        </div>
        <slot name="actions" />
      </div>
      <div ref="tabs" class="category-tabs" role="tablist" :aria-label="`${title}分类`">
        <button
          v-for="(category, index) in categories"
          :id="`tab-${category.id}`"
          :key="category.id"
          type="button"
          role="tab"
          :aria-selected="modelValue === category.id"
          :aria-controls="category.id"
          :tabindex="modelValue === category.id ? 0 : -1"
          @click="emit('update:modelValue', category.id)"
          @keydown="moveCategory($event, index)"
        >
          {{ category.label }}
        </button>
      </div>
    </header>
    <div ref="content" class="pane category-content">
      <slot />
    </div>
  </section>
</template>
