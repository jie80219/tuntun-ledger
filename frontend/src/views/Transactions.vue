<script setup lang="ts">
import { ref, watch } from 'vue'
import { get, type Txn } from '../api'
import { message, state } from '../store'
import { KIND } from '../format'
import EntryForm from '../EntryForm.vue'
import SyncBanner from '../SyncBanner.vue'
import TxRow from '../TxRow.vue'

const q = ref('')
const status = ref('')
const account = ref('')
const kind = ref('')
const list = ref<Txn[]>([])
const more = ref(false)
const error = ref('')
const adding = ref(false)
const PAGE = 50
let ticket = 0

async function load(next = false) {
  const mine = ++ticket
  const last = list.value.at(-1)
  const p = new URLSearchParams({ limit: String(PAGE) })
  for (const [k, v] of [['q', q.value.trim()], ['status', status.value], ['account_id', account.value], ['kind', kind.value]]) if (v) p.set(k, v)
  if (next && last) p.set('before', `${last.occurred_at},${last.seq}`)
  try {
    const rows = await get<Txn[]>(`/transactions?${p}`)
    if (mine !== ticket) return // 較舊的查詢晚回來，丟掉
    list.value = next ? [...list.value, ...rows] : rows
    more.value = rows.length === PAGE
    error.value = ''
  } catch (e) {
    if (mine === ticket) error.value = message(e)
  }
}
let timer = 0
watch(q, () => {
  clearTimeout(timer)
  timer = window.setTimeout(load, 250)
})
watch([status, account, kind, () => state.revision], () => load(), { immediate: true })
</script>

<template>
  <main class="page">
    <header class="topbar"><h1>交易</h1><button class="btn" @click="adding = true">記一筆</button></header>
    <SyncBanner />
    <input v-model="q" class="search" type="search" placeholder="搜尋商家或備註" aria-label="搜尋商家或備註" />
    <div class="chips"><button v-for="[v, l] in [['', '全部'], ['pending', '待入帳'], ['posted', '已入帳'], ['cancelled', '已取消']]" :key="v" :class="{ on: status === v }" @click="status = v">{{ l }}</button></div>
    <div class="list">
      <div class="field"><label for="t-acc">帳戶</label><select id="t-acc" v-model="account"><option value="">全部</option><option v-for="a in state.accounts" :key="a.id" :value="a.id">{{ a.name }}</option></select></div>
      <div class="field"><label for="t-kind">種類</label><select id="t-kind" v-model="kind"><option value="">全部</option><option v-for="(l, k) in KIND" :key="k" :value="k">{{ l }}</option></select></div>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="list.length" class="list"><RouterLink v-for="t in list" :key="t.id" :to="`/transactions/${t.id}`" class="row" :class="{ void: t.reversed_by || t.kind === 'reversal' || t.status === 'cancelled' }"><TxRow :t="t" /></RouterLink></div>
    <p v-else-if="!error" class="empty">沒有符合的交易</p>
    <button v-if="more" class="btn ghost block" @click="load(true)">載入更多</button>
    <EntryForm v-if="adding" @close="adding = false" />
  </main>
</template>
