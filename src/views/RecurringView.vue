<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { db } from '../db/schema'
import type { Recurring } from '../db/types'
import { useBook } from '../composables/useBook'
import { useLive } from '../composables/useLive'
import { useUi } from '../stores/ui'
import { describeFreq, nextDate } from '../domain/recurrence'
import { formatMoney } from '../domain/money'
import { summarizeRecurring } from '../domain/recurringStats'
import { rateTable } from '../domain/fx'
import { today } from '../domain/dates'
import TopBar from '../components/TopBar.vue'
import CatIcon from '../components/CatIcon.vue'

const ui = useUi()
const { bookId, currency, accountMap, categoryMap } = useBook()
const rules = useLive<Recurring[]>(() => db.recurring.where('bookId').equals(ui.bookId).toArray(), [], [bookId])

const rows = computed(() =>
  rules.value
    .map((r) => ({ r, next: r.active ? nextDate(r) : null }))
    .sort((a, b) => (a.next ?? '9999').localeCompare(b.next ?? '9999')),
)
function icon(r: Recurring) {
  if (r.template.kind === 'transfer') return '🔁'
  return categoryMap.value.get(r.template.categoryId ?? '')?.icon ?? '📦'
}

// 規則可以是帳戶以外的幣別（例如 USD 訂閱），所以依規則的幣別抓匯率
const rates = ref(new Map<string, number>())
const ratesReady = ref(false)
watch(
  [() => [...new Set(rules.value.map((r) => r.currency))].sort().join(), currency],
  async ([codes, quote], _, onCleanup) => {
    let stale = false
    onCleanup(() => (stale = true))
    ratesReady.value = false
    const res = await rateTable(codes ? codes.split(',') : [], quote)
    if (stale) return
    rates.value = res.rates
    ratesReady.value = true
  },
  { immediate: true },
)
const span = ref<'month' | 'year'>('month')
// 停在這頁放到背景，跨日或跨月後切回來要重算
const day = ref(today())
const refreshDay = () => (day.value = today())
onMounted(() => document.addEventListener('visibilitychange', refreshDay))
onUnmounted(() => document.removeEventListener('visibilitychange', refreshDay))
const stats = computed(() => summarizeRecurring(rules.value, accountMap.value, currency.value, rates.value, day.value))
const sums = computed(() => stats.value[span.value])
</script>

<template>
  <main class="page no-nav">
    <TopBar title="週期記帳" back>
      <RouterLink to="/recurring/new" class="icon-btn" aria-label="新增">＋</RouterLink>
    </TopBar>
    <p class="help">到期時開 App 就會自動補記。外幣訂閱會用扣款當天的匯率換算，也可以設成先待確認、等帳單出來再填實際金額。</p>

    <section v-if="stats.count || stats.missing.length" class="card">
      <div class="head">
        <span class="muted small">{{ span === 'month' ? '平均每月固定支出' : '每年固定支出' }}</span>
        <div class="seg">
          <button :class="{ on: span === 'month' }" @click="span = 'month'">每月</button>
          <button :class="{ on: span === 'year' }" @click="span = 'year'">每年</button>
        </div>
      </div>
      <div class="big num expense">{{ formatMoney(sums.expense, currency) }}</div>
      <div class="sub-stats">
        <div><span class="muted small">固定收入</span><b class="num income">{{ formatMoney(sums.income, currency) }}</b></div>
        <div><span class="muted small">扣掉後剩</span><b class="num" :class="{ expense: sums.net < 0 }">{{ formatMoney(sums.net, currency) }}</b></div>
      </div>
      <div v-if="stats.upcoming.count || !stats.missing.length" class="upcoming small">
        <template v-if="stats.upcoming.count">
          本月還有 {{ stats.upcoming.count }} 筆未入帳：
          <template v-if="stats.upcoming.expense">支出 <b class="num">{{ formatMoney(stats.upcoming.expense, currency) }}</b></template>
          <template v-if="stats.upcoming.expense && stats.upcoming.income">、</template>
          <template v-if="stats.upcoming.income">收入 <b class="num">{{ formatMoney(stats.upcoming.income, currency) }}</b></template>
        </template>
        <template v-else-if="!stats.missing.length">本月沒有其他待入帳的週期收支</template>
      </div>
      <div class="muted small note">進行中的 {{ stats.count }} 項，每週、每年等頻率已攤平；轉帳不計入，外幣以最近匯率估算。</div>
      <div v-if="stats.missing.length" class="small note">
        {{ ratesReady ? `⚠️ 取不到 ${stats.missing.join('、')} 匯率，這些項目沒有計入` : `${stats.missing.join('、')} 匯率載入中…` }}
      </div>
    </section>

    <div v-if="rows.length" class="list">
      <RouterLink v-for="{ r, next } in rows" :key="r.id" :to="`/recurring/${r.id}`" class="row" :class="{ muted: !next }">
        <CatIcon :icon="icon(r)" :color="categoryMap.get(r.template.categoryId ?? '')?.color" :size="38" />
        <span class="grow">
          <div>{{ r.name }} <span v-if="r.currency !== accountMap.get(r.template.accountId)?.currency" class="badge">{{ r.currency }}</span></div>
          <div class="sub">
            {{ describeFreq(r) }} · {{ accountMap.get(r.template.accountId)?.name ?? '?' }}
            · {{ next ? `下次 ${next}` : r.active ? '已結束' : '已暫停' }}
            <template v-if="r.fxMode === 'confirm' && r.currency !== accountMap.get(r.template.accountId)?.currency"> · 待確認模式</template>
          </div>
        </span>
        <span class="num" :class="r.template.kind">{{ formatMoney(r.amount, r.currency) }}</span>
        <span class="chev">›</span>
      </RouterLink>
    </div>
    <div v-else class="empty">
      <div style="font-size: 2.5rem">🗓️</div>
      還沒有週期記帳<br />房租、薪水、Netflix 都可以交給它
      <div style="margin-top: 14px"><RouterLink to="/recurring/new" class="btn">新增週期記帳</RouterLink></div>
    </div>
  </main>
</template>

<style scoped>
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.head .seg button { padding: 4px 14px; font-size: 0.8125rem; }
.big { font-size: 2rem; font-weight: 700; letter-spacing: -0.5px; }
.sub-stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-top: 8px; }
.sub-stats div { display: flex; flex-direction: column; }
.sub-stats b { font-size: 0.9375rem; }
.upcoming { margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--border); }
.note { margin-top: 4px; }
</style>
