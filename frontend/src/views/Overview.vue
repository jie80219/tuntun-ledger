<script setup lang="ts">
import { ref, watch } from 'vue'
import { get, type Txn } from '../api'
import { state } from '../store'
import { money, showTime } from '../format'
import EntryForm from '../EntryForm.vue'
import SyncBanner from '../SyncBanner.vue'
import TxRow from '../TxRow.vue'

interface Summary { month: string; net_worth_minor: number; income_minor: number; expense_minor: number; card_debt_minor: number; available_minor: number; pending_count: number; review_count: number }
const s = ref<Summary | null>(null)
const recent = ref<Txn[]>([])
const adding = ref(false)
watch(() => state.revision, async () => {
  try {
    ;[s.value, recent.value] = await Promise.all([get<Summary>('/summary'), get<Txn[]>('/transactions?limit=8')])
  } catch { /* 離線提示由 SyncBanner 顯示 */ }
}, { immediate: true })
</script>

<template>
  <main class="page">
    <header class="topbar"><h1>總覽</h1></header>
    <SyncBanner />
    <div v-if="s" class="card">
      <div class="small muted">淨資產</div>
      <div class="total num">{{ money(s.net_worth_minor) }}</div>
      <div class="pair num">
        <div class="small muted">{{ Number(s.month.slice(5)) }} 月支出<b class="expense">{{ money(s.expense_minor) }}</b></div>
        <div class="small muted">{{ Number(s.month.slice(5)) }} 月收入<b class="income">{{ money(s.income_minor) }}</b></div>
        <div class="small muted">卡費負債<b>{{ money(s.card_debt_minor) }}</b></div>
        <div class="small muted">預估可動用<b>{{ money(s.available_minor) }}</b></div>
      </div>
      <p class="small muted" style="margin: 12px 0 0">依帳本推算，不是銀行餘額。可動用額已扣除卡費與待入帳支出。</p>
    </div>
    <button class="btn block" @click="adding = true">記一筆</button>
    <div class="list" style="margin-top: 12px">
      <RouterLink to="/reviews" class="row"><span class="grow">待確認</span><span class="num">{{ s?.review_count ?? '–' }}</span><span class="chev">›</span></RouterLink>
      <div class="row"><span class="grow">待入帳</span><span class="num">{{ s?.pending_count ?? '–' }}</span></div>
      <div class="row"><span class="grow">最後同步</span><span class="num muted">{{ state.lastSync ? showTime(state.lastSync) : '尚未同步' }}</span></div>
    </div>
    <div class="section-label">最近交易</div>
    <div v-if="recent.length" class="list"><RouterLink v-for="t in recent" :key="t.id" :to="`/transactions/${t.id}`" class="row" :class="{ void: t.reversed_by || t.kind === 'reversal' }"><TxRow :t="t" /></RouterLink></div>
    <p v-else class="empty">{{ state.accounts.length ? '還沒有交易' : '先到「帳戶」新增銀行、現金或信用卡' }}</p>
    <EntryForm v-if="adding" @close="adding = false" />
  </main>
</template>
