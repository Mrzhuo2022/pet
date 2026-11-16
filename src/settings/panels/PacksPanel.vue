<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import PackCard from '../PackCard.vue';
import { settingsStore } from '../store';
import type { PackEntry } from '../../pet/petpack';

const PackEditor = defineAsyncComponent(() => import('../../PackEditor.vue'));

const {
  editing, packsTargetId, pets, petLabel, targetPackName, packQuery, packSort, busy,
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
            <div class="ctx">
              <span class="desc">作用于</span>
              <select v-model="packsTargetId" title="点皮肤 = 给这只桌宠换装">
                <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
              </select>
              <span v-if="targetPackName" class="tag on">使用中：{{ targetPackName }}</span>
            </div>
          </div>

          <div class="pack-tools">
            <input v-model="packQuery" class="search" type="search" placeholder="搜索皮肤名称或 id…" />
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

          <p class="hint">
            点击皮肤即给上方选中的桌宠换上；同一皮肤可以同时用在多只桌宠上。
            支持的导入方式：Live2D 模型文件夹（.model3.json 或解包的 model*.json）→ 自动生成配置；
            多张 PNG → 序列帧动画；单张 PNG → 静态桌宠；GIF → 自动抽帧。
            PSD 素材可先把各图层导出为 PNG 再批量导入。导入后点「编辑器」精调动作与文案。
          </p>
        </template>
        <PackEditor
          v-else
          :pack="editing"
          @saved="onEditorSaved"
          @cancel="closeEditor"
        />
      </section>
</template>

