<script setup lang="ts">
import { useLive } from '../composables/useLive'
import { getLog, type AutoLog } from '../io/notifyImport'

// 沒記到帳時，從這裡分辨是捷徑沒送來，還是送來了但被略過
const log = useLive<AutoLog[]>(getLog, [])
const ICON = { saved: '✅', skipped: '⏭️', incomplete: '✏️' }
const when = (t: number) => new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
</script>

<template>
  <details class="card log">
    <summary><b>最近收到的通知</b> <span class="small muted">{{ log.length ? `上次 ${when(log[0].at)}` : '還沒有收到' }}</span></summary>
    <p v-if="!log.length" class="small muted">有付款通知卻沒出現在這裡，代表捷徑沒有送過來：請檢查自動化有沒有打開、有沒有設成「立即執行」，以及 App 清單裡有沒有那家銀行。</p>
    <div v-for="(l, i) in log" :key="i" class="item small">
      <div>{{ ICON[l.status] }} {{ l.message }} <span class="muted">{{ when(l.at) }}</span></div>
      <div class="muted text">{{ l.text }}</div>
    </div>
  </details>
</template>

<style scoped>
summary { cursor: pointer; }
.item { border-top: 1px solid var(--border); padding: 8px 0; margin-top: 8px; }
.text { white-space: pre-line; overflow-wrap: anywhere; }
</style>
