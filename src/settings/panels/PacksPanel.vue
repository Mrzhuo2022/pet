<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import PackCard from '../PackCard.vue';
import { settingsStore } from '../store';
import type { PackEntry } from '../../pet/petpack';

const PackEditor = defineAsyncComponent(() => import('../../PackEditor.vue'));

const {
  editing, packsTargetId, pets, petLabel, targetPet, targetPackName, packQuery, packSort, busy,
  importFolder, importImages, importGif, importZip, visiblePacks, thumbs, targetPackId,
  expandedPackId, packDetails, activate, toggleDetails, exportPack, renamePack, openPackFolder,
  editManifest, reloadPack, remove, onEditorSaved, packs,
} = settingsStore;

function startEdit(p: PackEntry): void {
  editing.value = p;
}

function closeEditor(): void {
  editing.value = null;
}
</script>

<template>
      <section class="pane">
        <template v-if="!editing">
          <div class="pane-head">
            <div class="pane-title"><b>皮肤库</b></div>
            <div class="ctx">
              <span class="desc">作用于</span>
              <select v-model="packsTargetId" aria-label="更换哪只桌宠的皮肤">
                <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
              </select>
              <span v-if="targetPackName" class="tag on">使用中：{{ targetPackName }}</span>
            </div>
          </div>

          <div class="pack-tools">
            <input v-model="packQuery" class="search" type="search" aria-label="搜索皮肤" placeholder="搜索皮肤…" />
            <select v-model="packSort" title="排序方式">
              <option value="name">按名称</option>
              <option value="engine">按引擎</option>
              <option value="recent">按导入时间</option>
            </select>
          </div>

          <div class="actions">
            <button class="primary" :disabled="busy" @click="importFolder">导入模型文件夹</button>
            <button class="primary ghost-btn" :disabled="busy" @click="importImages">导入图片帧</button>
            <button class="primary ghost-btn" :disabled="busy" @click="importGif">导入 GIF</button>
            <button class="primary ghost-btn" :disabled="busy" @click="importZip">导入 ZIP</button>
          </div>

          <p class="hint-line">也可以把模型文件夹 / zip / PNG / GIF 直接拖进本窗口导入</p>

          <ul class="packs">
            <PackCard
              v-for="p in visiblePacks"
              :key="p.id"
              :pack="p"
              :thumb="thumbs[p.id] ?? null"
              :active="p.id === targetPackId"
              :target-name="targetPet ? petLabel(targetPet) : ''"
              :busy="busy"
              :expanded="expandedPackId === p.id"
              :details="packDetails[p.id] ?? null"
              @activate="activate(p)"
              @details="toggleDetails(p)"
              @edit="startEdit(p)"
              @export="exportPack(p)"
              @rename="renamePack(p)"
              @folder="openPackFolder(p)"
              @json="editManifest(p)"
              @reload="reloadPack(p)"
              @remove="remove(p)"
            />
          </ul>

          <p v-if="packs.length === 0" class="empty">
            暂无皮肤包。可导入 Live2D 模型文件夹、PNG 图片（多张=动画）、GIF 动图或含
            petpack.json 的皮肤 zip。
          </p>
          <p v-else-if="visiblePacks.length === 0" class="empty">没有匹配「{{ packQuery }}」的皮肤</p>

        </template>
        <PackEditor
          v-else
          :pack="editing"
          @saved="onEditorSaved"
          @cancel="closeEditor"
        />
      </section>
</template>

