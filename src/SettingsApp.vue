<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, watch } from 'vue';
import AppToast from './settings/AppToast.vue';
import PetCard from './settings/PetCard.vue';
import AboutPanel from './settings/panels/AboutPanel.vue';
import GlobalPanel from './settings/panels/GlobalPanel.vue';
import HistoryPanel from './settings/panels/HistoryPanel.vue';
import PacksPanel from './settings/panels/PacksPanel.vue';
import PetPanel from './settings/panels/PetPanel.vue';
import TodayPanel from './settings/panels/TodayPanel.vue';
import './settings/settings.css';
import { settingsStore } from './settings/store';

const {
  view, pets, selectedId, selectedPet, petLabel, packOf, thumbFor, isOnline, selectPet, renamePet,
  onCardToggle, busy, openAddDialog, openPacks, openHistoryView, setView, importProgress, importPct,
  dropActive, minimizeWindow, closeWindow, addOpen, addPickId, addDlgEl, packs, thumbs, packUsage,
  confirmAdd, gotoPacksFromAdd, closeAddDialog, pickAddId, nameDialog, nameInput, settleName,
  setupGroupSpy, clearGroupSpy, initSettingsWindow, disposeSettings,
} = settingsStore;

// 模板 ref（ref="addDlgEl" / ref="nameInput"）由 Vue 编译器按名字绑定，TS 不会把它算作一次读取
void addDlgEl;
void nameInput;

// pane 激活时挂载 scrollspy（DOM 才存在）：桌宠/全局都有分组导航
watch(view, (v) => {
  if (v === 'global' || v === 'pet') {
    void nextTick(() => setupGroupSpy());
  } else {
    clearGroupSpy();
  }
});

onMounted(() => {
  void initSettingsWindow();
});

onUnmounted(() => {
  disposeSettings();
});
</script>

<template>
  <div class="settings">
    <!-- 导入进度条（Rust 逐文件 emit 的 import-progress 事件） -->
    <div v-if="importProgress" class="import-progress" :title="importProgress.current">
      <div class="import-fill" :style="{ width: importPct }"></div>
    </div>

    <!-- 整窗拖拽导入遮罩（原生 drag-drop，不拦截落点） -->
    <div v-if="dropActive" class="drop-mask">
      <div class="drop-hint">松开鼠标导入皮肤（文件夹 / zip / PNG / GIF）</div>
    </div>

    <!-- 自绘标题栏（窗口无边框）：拖拽区 + 最小化/关闭 -->
    <div class="titlebar" data-tauri-drag-region>
      <span class="tb-title" data-tauri-drag-region>
        <!-- 粉色像素史莱姆小图标（与内置皮肤同款造型） -->
        <svg class="tb-slime" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            d="M12 4c5 0 8 4.2 8 9.5 0 2.5-1.6 4.5-4 4.5H8c-2.4 0-4-2-4-4.5C4 8.2 7 4 12 4Z"
            fill="#f08ab4"
            stroke="#b24a7a"
            stroke-width="1.6"
            stroke-linejoin="round"
          />
          <path
            d="M8.2 8.8c.6-1.5 1.7-2.5 3-2.9"
            fill="none"
            stroke="#ffd9ea"
            stroke-width="1.6"
            stroke-linecap="round"
          />
          <rect x="9" y="12" width="1.9" height="3.1" rx="0.95" fill="#2c2030" />
          <rect x="13.1" y="12" width="1.9" height="3.1" rx="0.95" fill="#2c2030" />
          <path
            d="M10.8 16.6c.4.5.8.7 1.2.7s.8-.2 1.2-.7"
            fill="none"
            stroke="#2c2030"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        </svg>
        Pet 桌宠 · 设置
      </span>
      <div class="tb-actions">
        <button class="tb-btn" title="最小化" @click="minimizeWindow">
          <svg viewBox="0 0 12 12" width="12" height="12">
            <path d="M2 6h8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>
        <button class="tb-btn close" title="关闭" @click="closeWindow">
          <svg viewBox="0 0 12 12" width="12" height="12">
            <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>
      </div>
    </div>

    <div class="body">
    <!-- 左栏：桌宠卡片 + 全局入口 -->
    <aside class="sidebar">
      <nav class="workspace-nav" aria-label="主导航">
        <button class="nav-item" :class="{ on: view === 'pet' }" :aria-current="view === 'pet' ? 'page' : undefined"
          @click="setView('pet')">桌宠</button>
        <button class="nav-item" :class="{ on: view === 'today' }" :aria-current="view === 'today' ? 'page' : undefined"
          @click="setView('today')">今日</button>
        <button class="nav-item" :class="{ on: view === 'packs' }" :aria-current="view === 'packs' ? 'page' : undefined"
          @click="openPacks()">皮肤库</button>
        <button class="nav-item" :class="{ on: view === 'history' }" :aria-current="view === 'history' ? 'page' : undefined"
          @click="openHistoryView">对话记录</button>
      </nav>
      <div class="side-head">
        <span class="side-title">我的桌宠 <small>{{ pets.length }}/6</small></span>
        <button class="ghost sm" aria-label="添加桌宠" :disabled="busy || pets.length >= 6"
          @click="openAddDialog">＋ 添加</button>
      </div>
      <div class="pet-list">
        <PetCard
          v-for="p in pets"
          :key="p.id"
          :label="petLabel(p)"
          :pack-name="packOf(p)?.name ?? '默认皮肤'"
          :thumb="thumbFor(p)"
          :selected="p.id === selectedId && view === 'pet'"
          :online="isOnline(p)"
          :lock-position="p.lockPosition"
          :sound-enabled="p.soundEnabled"
          :bubble-enabled="p.bubbleEnabled"
          @select="selectPet(p.id)"
          @rename="renamePet(p)"
          @toggle="(f) => onCardToggle(p, f)"
        />
      </div>
      <div class="side-foot">
        <button :class="{ 'nav-item': true, on: view === 'global' }" :aria-current="view === 'global' ? 'page' : undefined" @click="setView('global')">
          全局设置
        </button>
        <button :class="{ 'nav-item': true, on: view === 'about' }" :aria-current="view === 'about' ? 'page' : undefined" @click="setView('about')">
          关于
        </button>
      </div>
    </aside>

    <!-- 右栏内容 -->
    <main class="content">
      <!-- 桌宠设置 -->
      <PetPanel v-if="view === 'pet' && selectedPet" />
      <TodayPanel v-else-if="view === 'today'" />
      <!-- 全局设置 -->
      <GlobalPanel v-else-if="view === 'global'" />
      <!-- 皮肤库 -->
      <PacksPanel v-else-if="view === 'packs'" />
      <!-- 对话记录（完整对话链，含工具调用） -->
      <HistoryPanel v-else-if="view === 'history'" />
      <!-- 关于 -->
      <AboutPanel v-else />
    </main>
    </div>
    <!-- /.body -->

    <!-- 添加桌宠：选皮肤弹窗（单击选中，双击直接添加，Enter 确认） -->
    <div v-if="addOpen" class="dlg-mask" @click.self="closeAddDialog">
      <div ref="addDlgEl" class="dlg add-dlg" role="dialog" aria-labelledby="add-pet-title" tabindex="-1"
        @keydown.esc="closeAddDialog" @keydown.enter.self.prevent="confirmAdd">
        <b id="add-pet-title" class="dlg-title">添加桌宠 · 选一个皮肤</b>
        <div v-if="packs.length" class="pick-grid">
          <button
            v-for="p in packs"
            :key="p.id"
            :class="{ pick: true, on: p.id === addPickId }"
            :title="p.name"
            :aria-pressed="p.id === addPickId"
            @click="pickAddId(p.id)"
            @dblclick="confirmAdd"
          >
            <span class="pick-cover">
              <img v-if="thumbs[p.id]" :src="thumbs[p.id] ?? undefined" alt="" />
              <span v-else class="pick-ph">{{ p.engine === 'live2d' ? 'L2D' : 'SPR' }}</span>
              <span v-if="packUsage(p.id)" class="pick-used">已用 ×{{ packUsage(p.id) }}</span>
            </span>
            <span class="pick-name">{{ p.name }}</span>
          </button>
        </div>
        <p v-else class="empty">
          还没有可用皮肤。Live2D 模型文件夹、PNG 序列帧、GIF 或皮肤 zip 都能导入。
        </p>
        <div class="dlg-actions">
          <button class="ghost" @click="gotoPacksFromAdd">去皮肤库导入</button>
          <span class="dlg-space"></span>
          <button class="ghost" @click="closeAddDialog">取消</button>
          <button class="primary" :disabled="busy || !addPickId" @click="confirmAdd">添加</button>
        </div>
      </div>
    </div>

    <!-- 重命名输入框（Enter 确定 / Esc 取消） -->
    <div v-if="nameDialog" class="dlg-mask" @click.self="settleName(false)">
      <div class="dlg">
        <b class="dlg-title">{{ nameDialog.title }}</b>
        <input
          ref="nameInput"
          v-model="nameDialog.value"
          type="text"
          maxlength="64"
          @keydown.enter.prevent="settleName(true)"
          @keydown.esc="settleName(false)"
        />
        <div class="dlg-actions">
          <button class="ghost" @click="settleName(false)">取消</button>
          <button class="primary" @click="settleName(true)">确定</button>
        </div>
      </div>
    </div>

    <AppToast />
  </div>
</template>

