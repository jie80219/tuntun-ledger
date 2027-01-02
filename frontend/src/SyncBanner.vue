<script setup lang="ts">
import { dropQueued, state, sync } from './store'
import { money } from './format'
</script>

<template>
  <div v-if="!state.online || state.queue.length" class="banner pending">
    <span class="grow small">{{ state.online ? '' : '目前離線。' }}{{ state.queue.length ? `待同步 ${state.queue.length} 筆` : '畫面可能不是最新資料' }}</span>
    <button class="btn" :disabled="state.syncing" @click="sync(true)">{{ state.syncing ? '同步中…' : '重新連線' }}</button>
  </div>
  <div v-for="q in state.queue.filter((x) => x.error)" :key="q.key" class="banner pending">
    <span class="grow small">{{ money(q.body.amount_minor) }} 無法記帳：{{ q.error }}</span>
    <button class="btn ghost" @click="dropQueued(q.key)">移除</button>
  </div>
</template>
