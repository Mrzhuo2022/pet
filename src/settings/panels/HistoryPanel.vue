<script setup lang="ts">
import { settingsStore } from '../store';
import { toolArgsSummary, toolLabel } from '../../pet/chatLog';
import { IcPlus, IcSend, IcStop, IcTool } from '../../ui/icons';

const {
  pets, petLabel, histPetId, onHistPetChange, histSessions, histSessionId, clearHistAll,
  openHistSession, deleteHistSession, formatTime, histEntries, histChainEl, histDraft, histPet,
  histStreaming, onHistKeydown, stopHistStream, sendHistMessage, newHistConversation, histChatIssue, openHistSetup,
  histBusy, histLoading, histStarting, histStopping, histNotice,
} = settingsStore;

// 模板 ref（ref="histChainEl"）由 Vue 编译器按名字绑定，TS 不会把它算作一次读取
void histChainEl;
</script>

<template>
      <section class="pane history-panel">
        <div class="pane-head">
          <div class="pane-title">
            <b>对话记录</b>
            <span class="pane-sub">最近 50 个会话 · 单会话最近 200 条</span>
          </div>
          <div class="side">
            <select v-model="histPetId" class="txt" aria-label="查看哪只桌宠的对话记录" @change="onHistPetChange">
              <option v-if="pets.length === 0" value="" disabled>还没有桌宠</option>
              <option v-for="p in pets" :key="p.id" :value="p.id">{{ petLabel(p) }}</option>
            </select>
            <button class="ghost sm" :disabled="histSessions.length === 0" @click="clearHistAll">清空全部</button>
          </div>
        </div>

        <div class="hist-body">
          <div class="hist-sessions">
            <div v-if="histSessions.length === 0" class="hist-empty">还没有对话记录</div>
            <div
              v-for="s in histSessions"
              :key="s.id"
              class="hist-item"
              :class="{ on: s.id === histSessionId }"
              role="button"
              tabindex="0"
              @click="openHistSession(s.id)"
              @keydown.enter.self.prevent="openHistSession(s.id)"
              @keydown.space.self.prevent="openHistSession(s.id)"
            >
              <span class="hi-title">{{ s.title || '（无标题）' }}</span>
              <span class="hi-time">{{ formatTime(s.updatedAt) }}</span>
              <button class="hi-del" title="删除这个会话" @click.stop="deleteHistSession(s.id)">×</button>
            </div>
          </div>
          <div ref="histChainEl" class="hist-chain">
            <div v-if="histEntries.length === 0" class="hist-empty">
              {{ histLoading ? '正在读取会话…' : histSessionId === null ? (histChatIssue || '选择一个会话，或开始新对话') : '这个会话没有消息' }}
            </div>
            <div
              v-for="m in histEntries"
              :key="m.id"
              class="hmsg"
              :class="m.tool ? 'tool' : m.role === 'system' ? 'sys' : m.role"
            >
              <div v-if="m.tool" class="tool-card">
                <span class="tc-icon"><IcTool :size="13" /></span>
                <b>{{ toolLabel(m.tool.name) }}</b>
                <code class="tc-args">{{ toolArgsSummary(m.tool.name, m.tool.args) }}</code>
                <span class="tc-result">{{ m.tool.pending ? '调用中…' : m.tool.result }}</span>
              </div>
              <span v-else class="plain">{{ m.content }}<span v-if="m.streaming" class="hcursor">▌</span></span>
            </div>
          </div>
        </div>

        <!-- 对话入口：这里既是日志视图，也能直接聊 -->
        <div v-if="histNotice" class="hist-notice" :role="histNotice.error ? 'alert' : 'status'">{{ histNotice.text }}</div>
        <div v-else-if="histStarting && !histStreaming" class="hist-notice" role="status">正在发送…</div>
        <div class="hist-composer">
          <button class="ghost sm" title="开始新对话" @click="newHistConversation"><IcPlus :size="13" /></button>
          <input
            v-model="histDraft"
            class="txt grow"
            type="text"
            :placeholder="histPetId ? `和 ${petLabel(histPet() ?? pets[0])} 说点什么…（Enter 发送）` : '先选一只桌宠'"
            :disabled="!histPetId || histStreaming"
            @keydown="onHistKeydown"
          />
          <button v-if="histStreaming" class="ghost sm" :disabled="histStopping" title="停止生成" @click="stopHistStream">
            <IcStop :size="12" /> {{ histStopping ? '停止中…' : '停止' }}
          </button>
          <button v-else-if="histChatIssue && histPetId" class="ghost sm" @click="openHistSetup" :title="histChatIssue">去设置</button>
          <button v-else class="ghost sm" :disabled="!histDraft.trim() || !histPetId || histBusy" title="发送" @click="sendHistMessage">
            <IcSend :size="13" />
          </button>
        </div>
      </section>
</template>

<style scoped>
.hist-notice { color: var(--text-2); font-size: 12px; overflow-wrap: anywhere; }
.hist-notice[role="alert"] { color: var(--danger-ink); }
</style>

