<script setup lang="ts">
import { computed } from 'vue';
import { settingsStore } from '../store';
import SettingsCategoryPane from '../SettingsCategoryPane.vue';
import SettingsDrawer from '../SettingsDrawer.vue';
import SettingsSection from '../SettingsSection.vue';
import type { WalkFreq } from '../../pet/types';

const {
  selectedPet, selectedLabel, openPacks, petNav, petGroup, packOf, showSettingsSection,
  chatWithPet,
  scalePercent, onScaleChange, roamEnabled, onRoamChange, walkFreq, FREQ_TEXT,
  onFreqChange, walkSpeed, speedLabel, onWalkSpeedChange, lockPosition, onLockChange,
  flingEnabled, onFlingChange, followEnabled, onFollowChange, groundEnabled, onGroundChange,
  soundEnabled, onSoundChange, bubbleEnabled, onBubbleChange, ambientEnabled, onAmbientChange,
  gazeEnabled, onGazeChange, typingEnabled, onTypingChange, typingError,
  musicEnabled, onMusicChange, beatAction, onBeatActionChange, beatActionOptions, beatStyle,
  onBeatStyleChange, chatEnabled, onChatEnabledChange,
  updateSelected, personaPreset, presetRows, onResetPosition, busy, pets, duplicateSelected, removeSelected,
} = settingsStore;

const selectedSkinName = computed(() => selectedPet.value && packOf(selectedPet.value)?.name || '默认皮肤');
</script>

<template>
  <SettingsCategoryPane v-model="petGroup" :title="selectedLabel" description="仅作用于这只桌宠" :categories="petNav">
    <template #actions>
      <div class="side">
        <button class="primary" :disabled="!selectedPet" @click="selectedPet && chatWithPet(selectedPet.id)">聊天</button>
      </div>
    </template>
    <div v-show="petGroup === 'p-look'" class="group" id="p-look" role="tabpanel" aria-labelledby="tab-p-look" tabindex="0">
      <SettingsSection title="皮肤与大小">
        <div class="row">
          <div class="row-main">
            <b>当前皮肤</b>
            <span class="desc">{{ selectedSkinName }}</span>
          </div>
          <button type="button" class="ghost" @click="openPacks(selectedPet?.id)">更换皮肤</button>
        </div>
        <div class="row">
          <div class="row-main">
            <b>桌宠大小</b>
            <span class="desc">缩放（20%–200%），立即生效并自动记忆</span>
          </div>
          <div class="side">
            <input
              v-model.number="scalePercent"
              type="range"
              min="20"
              max="200"
              step="5"
              @change="onScaleChange"
            />
            <span class="pct">{{ scalePercent }}%</span>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="桌面位置">
        <label class="row clickable">
          <div class="row-main">
            <b>锁定位置</b>
            <span class="desc">开启后桌宠既不能被拖动，也不会自动走动</span>
          </div>
          <input v-model="lockPosition" type="checkbox" @change="onLockChange" />
        </label>
        <label class="row clickable">
          <div class="row-main">
            <b>任务栏模式</b>
            <span class="desc">贴着任务栏上沿活动，走动和跟随都沿地面</span>
          </div>
          <input v-model="groundEnabled" type="checkbox" @change="onGroundChange" />
        </label>
        <div class="row">
          <div class="row-main">
            <b>窗口位置</b>
            <span class="desc">拖动或散步结束后自动记忆位置</span>
          </div>
          <button class="ghost" @click="onResetPosition">重置位置</button>
        </div>
      </SettingsSection>
    </div>

    <div v-show="petGroup === 'p-behave'" class="group" id="p-behave" role="tabpanel" aria-labelledby="tab-p-behave" tabindex="0">
      <SettingsSection title="自主走动">
        <label class="row clickable">
          <div class="row-main">
            <b>自动走动</b>
            <span class="desc">空闲一段时间后在桌面上散步，点击或拖动会立即打断</span>
          </div>
          <input v-model="roamEnabled" type="checkbox" @change="onRoamChange" />
        </label>
        <div :class="{ row: true, sub: true, off: !roamEnabled }">
          <div class="row-main">
            <b>走动频率</b>
            <span class="desc">安静很少起身，活泼会经常起来溜达</span>
          </div>
          <div class="seg">
            <button
              v-for="f in (['quiet', 'normal', 'lively'] as WalkFreq[])"
              :key="f"
              :class="{ on: walkFreq === f }"
              :disabled="!roamEnabled"
              @click="onFreqChange(f)"
            >
              {{ FREQ_TEXT[f] }}
            </button>
          </div>
        </div>
        <div :class="{ row: true, sub: true, off: !roamEnabled }">
          <div class="row-main">
            <b>走动速度</b>
            <span class="desc">散步的步速，速度拉满会变成小跑</span>
          </div>
          <div class="side">
            <input
              v-model.number="walkSpeed"
              type="range"
              min="20"
              max="120"
              step="5"
              :disabled="!roamEnabled"
              @change="onWalkSpeedChange"
            />
            <span class="pct wide">{{ walkSpeed }} px/s · {{ speedLabel }}</span>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="鼠标与键盘">
        <label class="row clickable">
          <div class="row-main">
            <b>跟随鼠标</b>
            <span class="desc">空闲时慢慢走到鼠标旁，点击/拖拽时让开</span>
          </div>
          <input v-model="followEnabled" type="checkbox" @change="onFollowChange" />
        </label>
        <label class="row clickable">
          <div class="row-main">
            <b>视角跟随</b>
            <span class="desc">眼神看向鼠标方向，鼠标停下一会儿后会慢慢回正</span>
          </div>
          <input v-model="gazeEnabled" type="checkbox" @change="onGazeChange" />
        </label>
        <label class="row clickable">
          <div class="row-main">
            <b>拖拽抛掷</b>
            <span class="desc">甩出去会带惯性滑行一段，撞到屏幕边缘轻轻反弹</span>
          </div>
          <input v-model="flingEnabled" type="checkbox" @change="onFlingChange" />
        </label>
        <label class="row clickable">
          <div class="row-main">
            <b>打字反应</b>
            <span class="desc">打字时跟着点头；需要全局键盘监听（只计数，不记录内容）</span>
          </div>
          <input v-model="typingEnabled" type="checkbox" @change="onTypingChange" />
        </label>
        <p v-if="typingError" class="desc warn status-inline">打字反应当前不可用：{{ typingError }}</p>
      </SettingsSection>

      <SettingsDrawer drawer-key="pet.beat" title="音乐与节拍" :hint="musicEnabled ? '跟随节拍律动' : '已关闭'">
        <label class="row clickable">
          <div class="row-main">
            <b>音乐节拍</b>
            <span class="desc">跟随系统正在播放的声音律动，戴耳机也有效；抓不到系统声音时改用麦克风拾音</span>
          </div>
          <input v-model="musicEnabled" type="checkbox" @change="onMusicChange" />
        </label>
        <div class="row sub" :class="{ off: !musicEnabled }">
          <div class="row-main">
            <b>律动部位</b>
            <span class="desc" title="自动：Live2D 动头、精灵动身体；头层与身体有接缝时选只动身体">动头出现接缝时选「只动身体」</span>
          </div>
          <select v-model="beatStyle" class="txt" :disabled="!musicEnabled" @change="onBeatStyleChange">
            <option value="auto">自动</option>
            <option value="body">只动身体</option>
            <option value="head">只动头</option>
          </select>
        </div>
        <div class="row sub" :class="{ off: !musicEnabled }">
          <div class="row-main">
            <b>节拍动作</b>
            <span class="desc">每 8 拍播一次；「仅律动」只跟拍子</span>
          </div>
          <select v-model="beatAction" class="txt" :disabled="!musicEnabled" @change="onBeatActionChange">
            <option v-for="opt in beatActionOptions" :key="opt.key" :value="opt.key">
              {{ opt.label }}
            </option>
          </select>
        </div>
        <div class="section-footer">
          <button type="button" class="ghost sm" @click="showSettingsSection('g-sound')">全局节拍灵敏度</button>
        </div>
      </SettingsDrawer>
    </div>

    <div v-show="petGroup === 'p-inter'" class="group" id="p-inter" role="tabpanel" aria-labelledby="tab-p-inter" tabindex="0">
      <SettingsSection title="声音与气泡">
        <label class="row clickable">
          <div class="row-main">
            <b>点击音效</b>
            <span class="desc">点击桌宠时随机播放皮肤包里的音效</span>
          </div>
          <input v-model="soundEnabled" type="checkbox" @change="onSoundChange" />
        </label>
        <label class="row clickable">
          <div class="row-main">
            <b>气泡</b>
            <span class="desc">桌宠的台词气泡：点击台词、闲聊、AI 回答、任务播报都靠它显示</span>
          </div>
          <input v-model="bubbleEnabled" type="checkbox" @change="onBubbleChange" />
        </label>
        <label class="row clickable">
          <div class="row-main">
            <b>待机闲聊</b>
            <span class="desc">空闲时每隔一阵随机播一条动作和语音（有台词的皮肤会配气泡）；开启全局的「闲聊接入 AI」后台词由模型生成，消耗 API 额度</span>
          </div>
          <input v-model="ambientEnabled" type="checkbox" @change="onAmbientChange" />
        </label>
      </SettingsSection>

      <SettingsSection title="对话与人设">
        <label class="row clickable">
          <div class="row-main">
            <b>AI 对话</b>
            <span class="desc">右键桌宠聊天（需先在全局设置配置 AI）</span>
          </div>
          <input v-model="chatEnabled" type="checkbox" @change="onChatEnabledChange" />
        </label>
        <div :class="{ row: true, sub: true, off: !chatEnabled }">
          <div class="row-main">
            <b>AI 人设</b>
            <span class="desc">默认用皮肤人设；也可选自定义预设</span>
          </div>
          <select
            class="txt"
            :disabled="!chatEnabled"
            @change="updateSelected({ personaPreset: ($event.target as HTMLSelectElement).value })"
          >
            <option value="" :selected="!personaPreset">皮肤自带</option>
            <option v-for="p in presetRows" :key="p.id" :value="p.id" :selected="personaPreset === p.id">
              {{ p.name || p.id }}
            </option>
          </select>
        </div>
        <div class="section-footer">
          <button type="button" class="ghost sm" @click="showSettingsSection('g-ai')">配置全局 AI</button>
        </div>
      </SettingsSection>
    </div>

    <div v-show="petGroup === 'p-manage'" class="group" id="p-manage" role="tabpanel" aria-labelledby="tab-p-manage" tabindex="0">
      <SettingsSection title="实例管理">
        <div class="row">
          <div class="row-main">
            <b>复制这只</b>
            <span class="desc">再添一只同样偏好和大小的桌宠</span>
          </div>
          <button class="ghost" :disabled="busy || pets.length >= 6" @click="duplicateSelected">
            复制
          </button>
        </div>
        <div class="row">
          <div class="row-main">
            <b>移除这只</b>
            <span class="desc">从桌面移除（至少保留一只）</span>
          </div>
          <button class="ghost danger" :disabled="busy || pets.length <= 1" @click="removeSelected">
            移除
          </button>
        </div>
      </SettingsSection>
    </div>
  </SettingsCategoryPane>
</template>
