<script setup lang="ts">
import { settingsStore } from '../store';
import { IcArrowUpRight } from '../../ui/icons';
import ServiceKeyField from '../ServiceKeyField.vue';

const {
  globalNav, activeGroup, jumpToGroup, volumePercent, onVolumeChange, sfxEnabled, onSfxChange,
  bubbleSeconds, onBubbleSecChange, ambientIntervalSec, onAmbientIntervalChange, gravity,
  onGravityChange, bouncePercent, onBounceChange, flingMinSpeed, onFlingMinChange, drawerOpen,
  toggleDrawer, llmEnabled, onLlmToggle, LLM_PROVIDERS, llmProviderKey, applyProvider, apiUrlEl,
  llmBaseUrl, patchLlm, llmModel, llmModelsBusy, fetchModels, llmModels, llmApiKey, llmApiKeySet,
  saveApiKey, currentSignup, openSignup, clearApiKey, llmTestMsg, llmTestOk, llmTesting, onLlmTest,
  llmAsrApiKeySet, llmTtsApiKeySet, ttsBaseUrl, legacyApiKeyAvailable, migrateApiKey,
  newProfileName, profileNameEl, saveCurrentProfile, llmProfiles, applyProfile, removeProfile,
  llmTemperature, llmHistoryRounds, llmAmbient, llmToolsEnabled, llmToolClipboardEnabled, llmToolTaskDispatchEnabled, asrEngine,
  setAsrEngine, hotkeyError, typingError, asrDownloading, asrDownloadPct, asrLocal, deleteLocalModel,
  downloadLocalModel, llmAsrModel, llmAsrBaseUrl, ttsEnabled, ttsVoice, ttsModel, ttsSpeed,
  presetRows, addPreset, savePresets, PRESET_LANGS, removePreset, agentNotifyEnabled,
  patchAgentNotify, agentPort, onAgentPortChange, agentToken, regenToken, copyText, mcpUrl,
  mcpAddCommand, claudeHooksJson, addAgent, saveAgents, agentRows, removeAgent, reminders,
  queueRemindSave, DAY_LABELS, toggleAlarmDay, onAlarmMode, onAlarmToggle, removeAlarm, addAlarm, pets, petLabel,
  addPillTime, setPillTime, removePillTime, testRemind, addTodo, onTodoItemChange, uiTheme, setUiThemePref, alwaysOnTop,
  onTopChange, autoStart, onAutoStartChange, gatewayError,
} = settingsStore;

// 模板 ref（ref="apiUrlEl" / ref="profileNameEl"）由 Vue 编译器按名字绑定，TS 不会把它算作一次读取
void apiUrlEl;
void profileNameEl;
</script>

<template>
      <section class="pane">
        <div class="pane-head">
          <div class="pane-title">
            <b>全局设置</b>
            <span class="desc">作用于全部桌宠</span>
          </div>
        </div>
        <!-- 降级状态置顶：热键/键盘钩子失败不能藏在抽屉里 -->
        <div v-if="hotkeyError || typingError" class="status-card">
          <b>部分功能当前不可用</b>
          <span v-if="hotkeyError" class="status-line">Alt+Q 语音快捷键：{{ hotkeyError }}</span>
          <span v-if="typingError" class="status-line">打字反应：{{ typingError }}</span>
        </div>
        <!-- 分组导航：长页一键跳转（不用滚四屏找设置） -->
        <div class="group-nav">
          <button
            v-for="g in globalNav"
            :key="g.id"
            :class="{ on: activeGroup === g.id }"
            @click="jumpToGroup(g.id)"
          >
            {{ g.label }}
          </button>
        </div>
        <div class="groups">
          <div class="group" id="g-sound">
            <h3 class="group-title">声音与气泡</h3>
            <div class="row">
              <div class="row-main">
                <b>音量</b>
                <span class="desc">音效播放的音量大小（全部桌宠共用）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="volumePercent"
                  type="range"
                  min="0"
                  max="100"
                  step="5"
                  @change="onVolumeChange"
                />
                <span class="pct">{{ volumePercent }}%</span>
              </div>
            </div>
            <label class="row clickable">
              <div class="row-main">
                <b>互动音效</b>
                <span class="desc">聊天动物语、语音提示、任务完成音效（全部桌宠共用）</span>
              </div>
              <input v-model="sfxEnabled" type="checkbox" @change="onSfxChange" />
            </label>
            <div class="row">
              <div class="row-main">
                <b>气泡停留</b>
                <span class="desc">气泡在头顶停留的时长（全部桌宠共用）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="bubbleSeconds"
                  type="range"
                  min="1"
                  max="6"
                  step="0.5"
                  @change="onBubbleSecChange"
                />
                <span class="pct wide">{{ bubbleSeconds.toFixed(1) }} 秒</span>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <b>闲聊间隔</b>
                <span class="desc">空闲时桌宠隔多久可能自己说说话（最短间隔，实际随机浮动）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="ambientIntervalSec"
                  type="range"
                  min="15"
                  max="360"
                  step="5"
                  @change="onAmbientIntervalChange"
                />
                <span class="pct wide">{{ ambientIntervalSec }} 秒起</span>
              </div>
            </div>
          </div>

          <div class="group" id="g-ai">
            <h3 class="group-title">AI 对话</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>启用 AI 聊天</b>
                <span class="desc">配置 OpenAI 兼容 API 后，右键桌宠即可聊天</span>
              </div>
              <input v-model="llmEnabled" type="checkbox" @change="onLlmToggle" />
            </label>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>服务预设</b>
                <span class="desc">填入常用服务的地址与模型；其他兼容服务选「自定义」</span>
              </div>
              <div class="seg">
                <button
                  v-for="p in LLM_PROVIDERS"
                  :key="p.key"
                  :class="{ on: llmProviderKey === p.key }"
                  :disabled="!llmEnabled"
                  @click="applyProvider(p)"
                >
                  {{ p.name }}
                </button>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>API 地址</b>
                <span class="desc">OpenAI 兼容根地址，通常以 /v1 结尾</span>
              </div>
              <input
                ref="apiUrlEl"
                v-model="llmBaseUrl"
                class="txt wide"
                type="text"
                placeholder="https://api.openai.com/v1"
                :disabled="!llmEnabled"
                @change="patchLlm({ baseUrl: llmBaseUrl })"
              />
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>模型</b>
                <span class="desc">对话使用的模型名；点「获取列表」从服务商拉取可选模型（输入框下拉选择）</span>
              </div>
              <div class="side">
                <input
                  v-model="llmModel"
                  class="txt"
                  type="text"
                  list="llm-model-list"
                  placeholder="模型名（如 deepseek-flash）"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ model: llmModel })"
                />
                <button class="ghost sm" :disabled="!llmEnabled || llmModelsBusy" @click="fetchModels">
                  {{ llmModelsBusy ? '获取中…' : '获取列表' }}
                </button>
              </div>
              <datalist id="llm-model-list">
                <option v-for="m in llmModels" :key="m" :value="m" />
              </datalist>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>API key</b>
                <span class="desc">凭据按服务来源保存，切换服务时会自动选择该地址的凭据。</span>
              </div>
              <div class="side">
                <input
                  v-model="llmApiKey"
                  class="txt"
                  type="password"
                  autocomplete="off"
                  :placeholder="llmApiKeySet ? '已保存（输入新值覆盖）' : '粘贴 API key'"
                  :disabled="!llmEnabled"
                  @keydown.enter.prevent="saveApiKey"
                />
                <button v-if="currentSignup" class="ghost sm" :disabled="!llmEnabled" @click="openSignup">申请 key <IcArrowUpRight :size="12" /></button>
                <button v-if="llmApiKeySet" class="ghost sm" :disabled="!llmEnabled" @click="clearApiKey">清除</button>
                <button class="ghost sm" :disabled="!llmEnabled || !llmApiKey.trim()" @click="saveApiKey">保存</button>
              </div>
            </div>
            <div v-if="legacyApiKeyAvailable && !llmApiKeySet" class="row sub">
              <div class="row-main">
                <b>旧版 API key</b>
                <span class="desc">先切换到之前使用的 API 地址，再关联旧凭据。</span>
              </div>
              <button class="ghost sm" :disabled="!llmBaseUrl.trim()" @click="migrateApiKey">关联到当前地址</button>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>连接测试</b>
                <span class="desc">发一条 1 token 请求验证地址、key 与模型都可用</span>
              </div>
              <div class="side">
                <span v-if="llmTestMsg" class="test-result" :class="{ ok: llmTestOk, err: !llmTestOk }">{{ llmTestMsg }}</span>
                <button class="ghost sm" :disabled="!llmEnabled || llmTesting" @click="onLlmTest">
                  {{ llmTesting ? '测试中…' : '测试连接' }}
                </button>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('ai.adv') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('ai.adv')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>连接档案与高级参数</b>
                <span class="drawer-hint">配置档案 · 温度 · 记忆 · 工具</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>我的配置</b>
                <span class="desc">把当前地址 + 模型存成一键切换的配置（key 共用）</span>
              </div>
              <div class="side">
                <input
                  ref="profileNameEl"
                  v-model="newProfileName"
                  class="txt"
                  type="text"
                  placeholder="配置名（如 中转A）"
                  :disabled="!llmEnabled"
                  @keydown.enter.prevent="saveCurrentProfile"
                />
                <button class="ghost sm" :disabled="!llmEnabled || !llmBaseUrl.trim()" @click="saveCurrentProfile">存当前</button>
              </div>
            </div>
            <div v-if="llmProfiles.length > 0" :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>已存配置</b>
                <span class="desc">点击应用；旁边的 × 删除</span>
              </div>
              <div class="side">
                <span v-for="p in llmProfiles" :key="p.id" class="profile-chip" :class="{ off: !llmEnabled }">
                  <button class="chip-apply" :title="`${p.baseUrl} · ${p.model || '模型同上'}`" @click="applyProfile(p)">{{ p.name }}</button>
                  <button class="chip-del" title="删除这份配置" @click="removeProfile(p.id)">×</button>
                </span>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>回复温度</b>
                <span class="desc">越高越活泼跳脱，越低越稳</span>
              </div>
              <div class="side">
                <input
                  v-model.number="llmTemperature"
                  type="range"
                  min="0"
                  max="2"
                  step="0.1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ temperature: llmTemperature })"
                />
                <span class="pct">{{ llmTemperature.toFixed(1) }}</span>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>记忆轮数</b>
                <span class="desc">每次回复时携带的最近对话轮数（1 轮 = 你的一句 + 它的一句）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="llmHistoryRounds"
                  type="range"
                  min="2"
                  max="64"
                  step="2"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ historyRounds: llmHistoryRounds })"
                />
                <span class="pct">{{ llmHistoryRounds }} 轮</span>
              </div>
            </div>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>闲聊接入 AI</b>
                <span class="desc">每次闲聊都会调用模型接口、产生 API 费用；台词由模型按时间与人设现编，频率在「声音与气泡 → 闲聊间隔」调整</span>
              </div>
              <input v-model="llmAmbient" type="checkbox" :disabled="!llmEnabled" @change="patchLlm({ llmAmbient })" />
            </label>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>工具调用</b>
                <span class="desc">允许 AI 播动作、换装、管理提醒和打开网页。</span>
              </div>
              <input v-model="llmToolsEnabled" type="checkbox" :disabled="!llmEnabled" @change="patchLlm({ toolsEnabled: llmToolsEnabled })" />
            </label>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled || !llmToolsEnabled }">
              <div class="row-main">
                <b>剪贴板工具</b>
                <span class="desc">允许 AI 读写剪贴板文本。读取的文字会发送给当前 AI 服务。</span>
              </div>
              <input v-model="llmToolClipboardEnabled" type="checkbox" :disabled="!llmEnabled || !llmToolsEnabled"
                @change="patchLlm({ toolClipboardEnabled: llmToolClipboardEnabled })" />
            </label>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled || !llmToolsEnabled }">
              <div class="row-main">
                <b>任务派发工具</b>
                <span class="desc">允许 AI 将任务交给已配置的执行器在本机运行，并查询进度。</span>
              </div>
              <input v-model="llmToolTaskDispatchEnabled" type="checkbox" :disabled="!llmEnabled || !llmToolsEnabled"
                @change="patchLlm({ toolTaskDispatchEnabled: llmToolTaskDispatchEnabled })" />
            </label>
                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('ai.voice') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('ai.voice')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>语音输入与朗读</b>
                <span class="drawer-hint">识别引擎 · 语音快捷键 · TTS</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>语音识别引擎</b>
                <span class="desc">云端：录音上传到服务商转写；本地：录音不出机器，需先下载识别模型</span>
              </div>
              <div class="seg">
                <button :class="{ on: asrEngine === 'cloud' }" @click="setAsrEngine('cloud')">云端 API</button>
                <button :class="{ on: asrEngine === 'local' }" @click="setAsrEngine('local')">本地离线</button>
              </div>
            </div>
            <div class="row sub">
              <div class="row-main">
                <b>语音快捷键</b>
                <span class="desc">按住 Alt+Q 说话，松开发送；对最近交互的桌宠生效</span>
                <span v-if="hotkeyError" class="desc warn">Alt+Q 当前不可用：{{ hotkeyError }}。多为其他软件已占用该热键，关掉占用方后重启本应用即可恢复。</span>
              </div>
            </div>
            <template v-if="asrEngine === 'cloud'">
              <div :class="{ row: true, sub: true, off: !llmEnabled }">
                <div class="row-main">
                  <b>识别模型</b>
                  <span class="desc">需支持 /audio/transcriptions；识别服务商与对话不是同一家时，在这里单独填</span>
                </div>
                <div class="side">
                  <input
                    v-model="llmAsrModel"
                    class="txt"
                    type="text"
                    placeholder="whisper-1"
                    :disabled="!llmEnabled"
                    @change="patchLlm({ asrModel: llmAsrModel })"
                  />
                </div>
              </div>
              <div :class="{ row: true, sub: true, off: !llmEnabled }">
                <div class="row-main">
                  <b>识别服务地址</b>
                  <span class="desc">留空 = 复用上方 API 地址</span>
                </div>
                <input
                  v-model="llmAsrBaseUrl"
                  class="txt wide"
                  type="text"
                  placeholder="https://api.openai.com/v1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ asrBaseUrl: llmAsrBaseUrl })"
                />
              </div>
              <ServiceKeyField v-if="llmAsrBaseUrl.trim()" service="asr" :base-url="llmAsrBaseUrl"
                :saved="llmAsrApiKeySet" :disabled="!llmEnabled" />
            </template>
            <template v-else>
              <div class="row sub">
                <div class="row-main">
                  <b>本地识别模型</b>
                  <span class="desc">SenseVoiceSmall（中英日韩粤），约 239MB，离线可用</span>
                </div>
                <div class="side">
                  <template v-if="asrDownloading">
                    <span class="pct wide">{{ asrDownloadPct }}</span>
                  </template>
                  <template v-else-if="asrLocal.installed">
                    <span class="pct wide">{{ (asrLocal.modelBytes / 1024 / 1024).toFixed(0) }} MB 已就绪</span>
                    <button class="ghost sm" @click="deleteLocalModel">删除</button>
                  </template>
                  <button v-else class="ghost sm" @click="downloadLocalModel">下载模型</button>
                </div>
              </div>
              <div v-if="asrDownloading" class="row sub">
                <div class="dl-bar">
                  <div class="dl-fill" :style="{ width: asrDownloadPct }"></div>
                </div>
              </div>
            </template>
            <label class="row clickable" :class="{ sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>语音朗读（TTS）</b>
                <span class="desc">回复同时用语音读出（需 /v1/audio/speech）</span>
              </div>
              <input v-model="ttsEnabled" type="checkbox" :disabled="!llmEnabled" @change="patchLlm({ ttsEnabled })" />
            </label>
            <div v-if="ttsEnabled" class="row sub">
              <div class="row-main">
                <b>朗读服务地址</b>
                <span class="desc">留空时使用对话服务地址。</span>
              </div>
              <input v-model="ttsBaseUrl" class="txt wide" type="text" aria-label="朗读服务地址"
                :disabled="!llmEnabled" @change="patchLlm({ ttsBaseUrl })" />
            </div>
            <ServiceKeyField v-if="ttsEnabled && ttsBaseUrl.trim()" service="tts" :base-url="ttsBaseUrl"
              :saved="llmTtsApiKeySet" :disabled="!llmEnabled" />
            <div v-if="ttsEnabled" :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>TTS 音色 / 模型</b>
                <span class="desc">音色由服务商提供（如 alloy / nova / shimmer）</span>
              </div>
              <div class="side">
                <input
                  v-model="ttsVoice"
                  class="txt"
                  type="text"
                  placeholder="alloy"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ ttsVoice })"
                />
                <input
                  v-model="ttsModel"
                  class="txt"
                  type="text"
                  placeholder="tts-1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ ttsModel })"
                />
              </div>
            </div>
            <div v-if="ttsEnabled" :class="{ row: true, sub: true, off: !llmEnabled }">
              <div class="row-main">
                <b>朗读语速</b>
                <span class="desc">0.5 慢速 – 2.0 快速</span>
              </div>
              <div class="side">
                <input
                  v-model.number="ttsSpeed"
                  type="range"
                  min="0.5"
                  max="2"
                  step="0.1"
                  :disabled="!llmEnabled"
                  @change="patchLlm({ ttsSpeed: ttsSpeed })"
                />
                <span class="pct">{{ ttsSpeed.toFixed(1) }}x</span>
              </div>
            </div>
                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('ai.presets') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('ai.presets')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>人设预设</b>
                <span class="drawer-hint">{{ presetRows.length }} 个预设 · 每只桌宠可选用</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div class="row" :class="{ off: !llmEnabled }">
              <div class="row-main">
                <b>人设预设</b>
                <span class="desc">自定义 system prompt 与回复语言；在桌宠设置里选用</span>
              </div>
              <div class="side">
                <button class="ghost sm" :disabled="!llmEnabled" @click="addPreset">添加</button>
                <button class="ghost sm" :disabled="!llmEnabled" @click="savePresets">保存</button>
              </div>
            </div>
            <div v-for="(p, i) in presetRows" :key="p.id" class="pr-card" :class="{ off: !llmEnabled }">
              <div class="pr-line">
                <input v-model="p.name" class="txt" placeholder="预设名称（如 猫娘）" />
                <select v-model="p.language" class="txt" title="回复语言">
                  <option v-for="l in PRESET_LANGS" :key="l.v" :value="l.v">{{ l.label }}</option>
                </select>
                <button class="ag-del" title="删除这个预设" @click="removePreset(i)">×</button>
              </div>
              <textarea
                v-model="p.prompt"
                class="pr-prompt"
                rows="3"
                placeholder="人设正文（system prompt），如：你是黏人的猫娘助手，说话带喵～"
                spellcheck="false"
              ></textarea>
            </div>
                </div>
              </div>
            </div>
          </div>

          <div class="group" id="g-remind">
            <h3 class="group-title">提醒</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>启用提醒</b>
                <span class="desc">到点时桌宠旁会出现提醒卡，可完成、稍后提醒或关闭。</span>
              </div>
              <input v-model="reminders.enabled" type="checkbox" @change="queueRemindSave" />
            </label>

            <div class="drawer" :class="{ open: drawerOpen('remind.alarm') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.alarm')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>闹钟</b>
                <span class="drawer-hint">{{ reminders.alarms.length }} 条闹钟</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 闹钟 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>闹钟</b>
                <span class="desc">每周固定时刻，或「N 分钟后」倒计时（可循环）；可指定由哪只桌宠提醒</span>
                <div v-for="a in reminders.alarms" :key="a.id" class="rm-item">
                  <input v-model="a.on" type="checkbox" title="启用" @change="onAlarmToggle(a)" />
                  <select v-model="a.mode" class="rm-mode" @change="onAlarmMode(a)">
                    <option value="weekly">每周</option>
                    <option value="after">倒计时</option>
                  </select>
                  <template v-if="a.mode === 'weekly'">
                    <input v-model="a.time" type="time" class="rm-time" aria-label="提醒时间" @change="queueRemindSave" />
                    <button
                      v-for="(lbl, d) in DAY_LABELS"
                      :key="d"
                      type="button"
                      class="rm-day"
                      :class="{ on: a.days.includes(d) }"
                      @click="toggleAlarmDay(a, d)"
                    >
                      {{ lbl }}
                    </button>
                  </template>
                  <template v-else>
                    <span class="rm-after">
                      <input v-model.number="a.afterMin" type="number" min="1" max="1440" aria-label="几分钟后提醒" @change="queueRemindSave" /> 分钟后
                    </span>
                    <label class="rm-inline"><input v-model="a.repeat" type="checkbox" @change="queueRemindSave" />循环</label>
                  </template>
                  <input v-model="a.memo" class="rm-memo" placeholder="备注（可选）" maxlength="40" @change="queueRemindSave" />
                  <select v-model="a.target" class="rm-target" @change="queueRemindSave">
                    <option value="all">全部桌宠</option>
                    <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
                  </select>
                  <button type="button" class="rm-x" title="删除" @click="removeAlarm(a.id)">×</button>
                </div>
                <button type="button" class="rm-add" @click="addAlarm">＋ 添加闹钟</button>
              </div>
            </div>

                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('remind.pill') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.pill')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>吃药提醒</b>
                <span class="drawer-hint">{{ reminders.pill.times.length }} 个时段</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 吃药 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>吃药提醒</b>
                <span class="desc">每天可设多个时段。开启打卡后，点「已服用」会记录当天的服药时段。</span>
                <div class="rm-item">
                  <input v-model="reminders.pill.on" type="checkbox" @change="queueRemindSave" />
                  <span v-for="(t, i) in reminders.pill.times" :key="i" class="rm-slot">
                    <input
                      type="time"
                      class="rm-time"
                      aria-label="吃药时段"
                      :value="t"
                      @change="setPillTime(i, ($event.target as HTMLInputElement).value, $event.target as HTMLInputElement)"
                    />
                    <button type="button" class="rm-x" title="删除这个时段" @click="removePillTime(i)">×</button>
                  </span>
                  <button type="button" class="rm-add slim" :disabled="reminders.pill.times.length >= 8" @click="addPillTime">＋ 时段</button>
                  <input v-model="reminders.pill.memo" class="rm-memo" placeholder="药名/备注" maxlength="40" @change="queueRemindSave" />
                  <label class="rm-inline"><input v-model="reminders.pill.track" type="checkbox" @change="queueRemindSave" />打卡</label>
                  <button type="button" class="rm-test" @click="testRemind('pill')">试一下</button>
                </div>
              </div>
            </div>

                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('remind.water') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.water')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>喝水提醒</b>
                <span class="drawer-hint">{{ reminders.water.from }}–{{ reminders.water.to }}</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 喝水 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>喝水提醒</b>
                <span class="desc">在时间段内按间隔提醒</span>
                <div class="rm-item">
                  <input v-model="reminders.water.on" type="checkbox" @change="queueRemindSave" />
                  <span class="rm-after">每隔</span>
                  <select v-model.number="reminders.water.everyMin" class="rm-mode" @change="queueRemindSave">
                    <option :value="30">30 分钟</option>
                    <option :value="45">45 分钟</option>
                    <option :value="60">60 分钟</option>
                    <option :value="90">90 分钟</option>
                    <option :value="120">2 小时</option>
                  </select>
                  <input v-model="reminders.water.from" type="time" class="rm-time" @change="queueRemindSave" />
                  <span class="rm-after">至</span>
                  <input v-model="reminders.water.to" type="time" class="rm-time" @change="queueRemindSave" />
                  <button
                    v-for="(lbl, d) in DAY_LABELS"
                    :key="d"
                    type="button"
                    class="rm-day"
                    :class="{ on: reminders.water.days.includes(d) }"
                    @click="reminders.water.days = reminders.water.days.includes(d) ? reminders.water.days.filter((x) => x !== d) : [...reminders.water.days, d].sort((x, y) => x - y); queueRemindSave()"
                  >
                    {{ lbl }}
                  </button>
                  <button type="button" class="rm-test" @click="testRemind('water')">试一下</button>
                </div>
              </div>
            </div>

                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('remind.todo') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('remind.todo')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>待办清单</b>
                <span class="drawer-hint">{{ reminders.todo.items.length }} 项待办</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <!-- 待办 -->
            <div class="row" :class="{ off: !reminders.enabled }">
              <div class="row-main">
                <b>待办清单</b>
                <span class="desc">按间隔提醒第一条未完成项；全部完成即安静</span>
                <div class="rm-item">
                  <input v-model="reminders.todo.on" type="checkbox" @change="queueRemindSave" />
                  <span class="rm-after">每隔</span>
                  <select v-model.number="reminders.todo.everyMin" class="rm-mode" @change="queueRemindSave">
                    <option :value="30">30 分钟</option>
                    <option :value="60">60 分钟</option>
                    <option :value="120">2 小时</option>
                    <option :value="240">4 小时</option>
                  </select>
                  <button type="button" class="rm-test" @click="testRemind('todo')">试一下</button>
                </div>
                <div v-for="it in reminders.todo.items" :key="it.id" class="rm-item todo">
                  <input :checked="it.done" type="checkbox" aria-label="完成待办"
                    @change="settingsStore.setTodoDone(it.id, ($event.target as HTMLInputElement).checked)" />
                  <input v-model="it.text" class="rm-memo grow" placeholder="要做什么…" maxlength="60" @change="onTodoItemChange" />
                  <button type="button" class="rm-x" title="删除" @click="reminders.todo.items = reminders.todo.items.filter((x) => x.id !== it.id); queueRemindSave()">×</button>
                </div>
                <button type="button" class="rm-add" @click="addTodo">＋ 添加待办</button>
              </div>
            </div>
                </div>
              </div>
            </div>
          </div>

          <div class="group" id="g-agent">
            <h3 class="group-title">Agent 协作</h3>
            <label class="row clickable">
              <div class="row-main">
                <b>Agent 通知网关</b>
                <span class="desc">本机通知服务：编码 agent 完成任务时桌宠播报</span>
              </div>
              <input v-model="agentNotifyEnabled" type="checkbox" @change="patchAgentNotify({ enabled: agentNotifyEnabled })" />
            </label>
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>端口</b>
                <span class="desc">只监听本机回环地址，外部机器无法访问</span>
              </div>
              <input
                v-model.number="agentPort"
                class="txt"
                type="number"
                min="1024"
                max="65535"
                :disabled="!agentNotifyEnabled"
                @change="onAgentPortChange"
              />
            </div>
            <!-- 网关绑定失败（端口被占用等）：Rust 经 agent-gateway-status 广播原因 -->
            <p v-if="agentNotifyEnabled && gatewayError" class="desc gateway-error">
              网关没能启动，agent 现在连不上：{{ gatewayError }}。换一个端口，或关掉占用它的程序后再试。
            </p>
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>访问令牌</b>
                <span class="desc">请求头需带 Bearer 令牌，重新生成后旧令牌立即失效</span>
              </div>
              <div class="side">
                <input class="txt mono" :value="agentToken" readonly :disabled="!agentNotifyEnabled" />
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="regenToken">重新生成</button>
                <button class="ghost sm" :disabled="!agentNotifyEnabled || !agentToken" @click="copyText(agentToken, '令牌')">复制</button>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('agent.access') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('agent.access')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>接入方式：MCP / Hooks</b>
                <span class="drawer-hint">MCP 地址 · CLI 命令 · hooks 模板</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>MCP 接入</b>
                <span class="desc">填地址与 Bearer 令牌即可自主播报</span>
              </div>
              <div class="side">
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="copyText(mcpUrl, 'MCP 地址')">复制地址</button>
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="copyText(mcpAddCommand, 'CLI 接入命令')">CLI 命令</button>
              </div>
            </div>
            <div :class="{ row: true, sub: true, off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>Claude Code hooks 模板</b>
                <span class="desc">合并进 ~/.claude/settings.json 的 hooks 字段（不要整段覆盖）：任务结束自动播报</span>
              </div>
              <div class="side">
                <button class="ghost sm" :disabled="!agentNotifyEnabled" @click="copyText(claudeHooksJson, 'hooks 模板')">复制 JSON</button>
              </div>
            </div>
                </div>
              </div>
            </div>
            <div class="drawer" :class="{ open: drawerOpen('agent.tasks') }">
              <button class="drawer-head" type="button" @click="toggleDrawer('agent.tasks')">
                <svg class="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <b>任务 agent 配置</b>
                <span class="drawer-hint">{{ agentRows.length }} 个可派发目标</span>
              </button>
              <div class="drawer-body">
                <div class="drawer-in">
            <div class="row" :class="{ off: !agentNotifyEnabled }">
              <div class="row-main">
                <b>任务 agent 配置</b>
                <span class="desc">可被 AI 派发任务的编程 agent（如 Claude Code、Codex）的命令；参数一行一个，{prompt} 替换为任务内容；命令在本机执行</span>
              </div>
              <div class="side">
                <button class="ghost sm" @click="addAgent">添加</button>
                <button class="ghost sm" @click="saveAgents">保存</button>
              </div>
            </div>
            <div v-for="(r, i) in agentRows" :key="r.id" class="ag-card" :class="{ off: !agentNotifyEnabled }">
              <div class="ag-line">
                <input v-model="r.name" class="txt" placeholder="名称（如 Codex）" />
                <input v-model="r.id" class="txt mono id" placeholder="id" spellcheck="false" />
                <button class="ag-del" title="删除这个 agent" @click="removeAgent(i)">×</button>
              </div>
              <div class="ag-line">
                <input v-model="r.command" class="txt mono grow" placeholder="命令（如 claude / codex）" spellcheck="false" />
              </div>
              <textarea
                v-model="r.argsText"
                class="ag-args"
                rows="2"
                placeholder="参数，一行一个；{prompt} = 任务内容"
                spellcheck="false"
              ></textarea>
            </div>
                </div>
              </div>
            </div>
          </div>

          <div class="group" id="g-physics">
            <h3 class="group-title">抛掷物理</h3>
            <div class="row">
              <div class="row-main">
                <b>重力</b>
                <span class="desc">抛出去后的下坠加速度（任务栏模式生效），越大摔得越快</span>
              </div>
              <div class="side">
                <input
                  v-model.number="gravity"
                  type="range"
                  min="1000"
                  max="8000"
                  step="250"
                  @change="onGravityChange"
                />
                <span class="pct wide">{{ gravity }} px/s²</span>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <b>弹性</b>
                <span class="desc">撞墙和落地时的反弹强度，0% 落地不弹直接趴下</span>
              </div>
              <div class="side">
                <input
                  v-model.number="bouncePercent"
                  type="range"
                  min="0"
                  max="80"
                  step="5"
                  @change="onBounceChange"
                />
                <span class="pct">{{ bouncePercent }}%</span>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <b>抛掷门槛</b>
                <span class="desc">松手速度超过它才会惯性滑行，低于则直接落下（调低更容易甩飞）</span>
              </div>
              <div class="side">
                <input
                  v-model.number="flingMinSpeed"
                  type="range"
                  min="100"
                  max="500"
                  step="10"
                  @change="onFlingMinChange"
                />
                <span class="pct wide">{{ flingMinSpeed }} px/s</span>
              </div>
            </div>
          </div>

          <div class="group" id="g-window">
            <h3 class="group-title">窗口与系统</h3>
            <div class="row">
              <div class="row-main">
                <b>界面主题</b>
                <span class="desc">设置、聊天等界面的深浅色，不影响桌宠皮肤；跟随系统 = 跟随 Windows 深浅色</span>
              </div>
              <div class="seg">
                <button :class="{ on: uiTheme === 'system' }" @click="setUiThemePref('system')">跟随系统</button>
                <button :class="{ on: uiTheme === 'light' }" @click="setUiThemePref('light')">浅色</button>
                <button :class="{ on: uiTheme === 'dark' }" @click="setUiThemePref('dark')">深色</button>
              </div>
            </div>
            <label class="row clickable">
              <div class="row-main">
                <b>窗口置顶</b>
                <span class="desc">统一设置所有桌宠窗口的置顶状态</span>
              </div>
              <input v-model="alwaysOnTop" type="checkbox" @change="onTopChange" />
            </label>
            <label class="row clickable">
              <div class="row-main">
                <b>开机自启</b>
                <span class="desc">登录 Windows 后自动运行全部桌宠</span>
              </div>
              <input v-model="autoStart" type="checkbox" @change="onAutoStartChange" />
            </label>
          </div>
        </div>
      </section>
</template>

