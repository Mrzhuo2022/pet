<script setup lang="ts">
import { computed } from 'vue';
import { settingsStore } from './store';

const props = defineProps<{ drawerKey: string; title: string; hint?: string }>();
const id = computed(() => `drawer-${props.drawerKey.replace(/\./g, '-')}`);
const expanded = computed(() => settingsStore.drawerOpen(props.drawerKey));
</script>

<template>
  <div class="drawer" :class="{ open: expanded }">
    <button
      class="drawer-head"
      type="button"
      :aria-expanded="expanded"
      :aria-controls="id"
      @click="settingsStore.toggleDrawer(drawerKey)"
    >
      <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <b>{{ title }}</b>
      <span v-if="hint" class="drawer-hint">{{ hint }}</span>
    </button>
    <div :id="id" class="drawer-body" :inert="!expanded">
      <div class="drawer-in">
        <slot />
      </div>
    </div>
  </div>
</template>
