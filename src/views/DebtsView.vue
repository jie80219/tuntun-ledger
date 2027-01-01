<script setup lang="ts">
import { computed, ref } from 'vue'
import { db, uid } from '../db/schema'
import type { Settlement } from '../db/types'
import type { Debt } from '../domain/debts'
import { useBook } from '../composables/useBook'
import { useShare } from '../composables/useShare'
import { useUi } from '../stores/ui'
import { evaluate } from '../domain/calc'
import { today } from '../domain/dates'
import { formatMoney, toMajor, toMinor } from '../domain/money'
import TopBar from '../components/TopBar.vue'
import Sheet from '../components/Sheet.vue'

const ui = useUi()
const { currency } = useBook()
const { debts, settlements, nameOf } = useShare()
const history = computed(() => [...settlements.value].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt))

const paying = ref<Debt | null>(null)
const amount = ref('')
const date = ref(today())
function open(d: Debt) {
  paying.value = d
  amount.value = String(toMajor(d.amount, currency.value))
  date.value = today()
}
async function save() {
  const d = paying.value!
  const n = toMinor(Math.max(0, evaluate(amount.value)), currency.value)
  if (!n || n > d.amount) return ui.notify(n ? `最多 ${formatMoney(d.amount, currency.value)}` : '請輸入金額')
  const now = Date.now()
  await db.settlements.add({ id: uid(), bookId: ui.bookId, from: d.from, to: d.to, amount: n, date: date.value, createdAt: now, updatedAt: now })
  ui.notify(n === d.amount ? '已結清' : '已記錄部分還款')
  paying.value = null
}
const removing = ref<Settlement | null>(null)
async function remove() {
  await db.settlements.delete(removing.value!.id)
  removing.value = null
}
</script>

<template>
  <main class="page no-nav">
    <TopBar title="拆帳結算" back />
    <div v-if="!debts.length" class="empty"><div class="big">🤝</div>目前沒有人欠錢</div>
    <div v-else class="list">
      <div v-for="d in debts" :key="d.from + d.to" class="row">
        <span class="grow">{{ nameOf(d.from) }} 要給 {{ nameOf(d.to) }}<div class="num amt">{{ formatMoney(d.amount, currency) }}</div></span>
        <button class="btn" @click="open(d)">結清</button>
      </div>
    </div>
    <p class="help">依每筆支出的拆帳計算，已經換算成最少的還款次數。結清只記錄誰還了誰，不會改變帳戶餘額和收支。</p>

    <template v-if="history.length">
      <div class="section-label">還款紀錄</div>
      <div class="list">
        <button v-for="s in history" :key="s.id" class="row" @click="removing = s">
          <span class="grow">{{ nameOf(s.from) }} 還給 {{ nameOf(s.to) }}<div class="sub">{{ s.date }}</div></span>
          <span class="num">{{ formatMoney(s.amount, currency) }}</span>
        </button>
      </div>
    </template>

    <Sheet v-if="paying" :title="`${nameOf(paying.from)}還給${nameOf(paying.to)}`" @close="paying = null">
      <div class="list">
        <div class="field"><label>金額</label><input v-model="amount" inputmode="decimal" aria-label="還款金額" /></div>
        <div class="field"><label>日期</label><input v-model="date" type="date" aria-label="還款日期" /></div>
      </div>
      <p class="help">只還一部分的話，改成實際金額就好。</p>
      <button class="btn block" @click="save">記錄還款</button>
    </Sheet>
    <Sheet v-if="removing" title="刪除這筆還款紀錄？" @close="removing = null">
      <p class="help">刪除後，{{ formatMoney(removing.amount, currency) }} 會重新算進欠款。</p>
      <button class="btn danger block" @click="remove">刪除</button>
    </Sheet>
  </main>
</template>

<style scoped>
.amt { font-size: 1.25rem; font-weight: 700; }
</style>
