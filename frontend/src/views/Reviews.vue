<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import TopBar from '../../../src/components/TopBar.vue'
import { get, post, type Txn } from '../api'
import { accountName, message, notify, state, sync } from '../store'
import { FIELD, KIND, money, nowLocal, parseTwd, rfc3339 } from '../format'
import TxRow from '../TxRow.vue'

interface Review {
  id: string
  type: 'match' | 'refund' | 'incomplete' | 'currency' | 'balance_diff'
  account_id: string | null
  detail: { missing?: string[]; balance_minor?: number; ledger_minor?: number; diff_minor?: number }
  transaction: Txn | null
  candidates: Txn[]
  event: { merchant?: string } | null
}
const TITLE = { match: '是不是同一筆？', refund: '這筆退款對應哪筆刷卡？', incomplete: '資料不完整', currency: '外幣交易，目前不支援入帳', balance_diff: '餘額不一致' }
const list = ref<Review[] | null>(null)
const error = ref('')
const busy = ref(false)
const fill = reactive<Record<string, Record<string, string>>>({})
watch(() => state.revision, async () => {
  try {
    list.value = await get<Review[]>('/reviews')
    for (const r of list.value) fill[r.id] ??= { amount_minor: '', account_id: '', kind: 'card_purchase', occurred_at: nowLocal(), currency: 'TWD' }
    error.value = ''
  } catch (e) {
    error.value = message(e)
  }
}, { immediate: true })

async function decide(r: Review, body: object, done: string) {
  busy.value = true
  error.value = ''
  try {
    await post(`/reviews/${r.id}/resolve`, body)
    notify(done)
    await sync(true)
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
function complete(r: Review) {
  const v = fill[r.id]
  const fields: Record<string, unknown> = {}
  for (const k of r.detail.missing ?? []) {
    fields[k] = k === 'amount_minor' ? parseTwd(v[k]) : k === 'occurred_at' ? rfc3339(v[k]) : v[k]
    if (!fields[k]) return (error.value = `請填寫${FIELD[k]}`)
  }
  decide(r, { action: 'complete', fields }, '已補上')
}
</script>

<template>
  <main class="page no-nav">
    <TopBar title="待確認" back />
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="list && !list.length" class="empty">沒有待確認的事項</p>
    <section v-for="r in list ?? []" :key="r.id" class="card">
      <b>{{ TITLE[r.type] }}</b>
      <div v-if="r.transaction" class="row" style="padding-inline: 0"><TxRow :t="r.transaction" /></div>

      <template v-if="r.type === 'match' || r.type === 'refund'">
        <p class="small muted">{{ r.type === 'match' ? '可能相同的交易：' : '選擇原本的刷卡交易：' }}</p>
        <div v-for="c in r.candidates" :key="c.id" class="row" style="padding-inline: 0">
          <TxRow :t="c" />
          <button class="btn ghost" :disabled="busy" @click="decide(r, { action: 'pair', transaction_id: c.id }, r.type === 'match' ? '已合併為同一筆' : '已關聯')">{{ r.type === 'match' ? '同一筆' : '選這筆' }}</button>
        </div>
        <p v-if="!r.candidates.length" class="small muted">{{ r.type === 'refund' ? '還沒有原交易。匯入或新增原本的刷卡交易後，可到該筆登記退款。' : '相似的交易已不存在。' }}</p>
        <button v-if="r.type === 'match'" class="btn block" :disabled="busy" @click="decide(r, { action: 'separate' }, '已保留為不同交易')">都不是，分開保留</button>
      </template>
      <template v-else-if="r.type === 'incomplete'">
        <p class="small muted">{{ r.event?.merchant || '未知商家' }}：缺少{{ (r.detail.missing ?? []).map((m) => FIELD[m]).join('、') }}</p>
        <template v-for="m in r.detail.missing" :key="m">
          <div class="field">
            <label :for="`${r.id}-${m}`">{{ FIELD[m] }}</label>
            <select v-if="m === 'account_id'" :id="`${r.id}-${m}`" v-model="fill[r.id][m]"><option v-for="a in state.accounts" :key="a.id" :value="a.id">{{ a.name }}</option></select>
            <select v-else-if="m === 'kind'" :id="`${r.id}-${m}`" v-model="fill[r.id][m]"><option v-for="k in ['card_purchase', 'expense', 'income'] as const" :key="k" :value="k">{{ KIND[k] }}</option></select>
            <input v-else :id="`${r.id}-${m}`" v-model="fill[r.id][m]" :type="m === 'occurred_at' ? 'datetime-local' : 'text'" :inputmode="m === 'amount_minor' ? 'numeric' : undefined" />
          </div>
        </template>
        <div class="actions"><button class="btn" :disabled="busy" @click="complete(r)">補上</button><button class="btn ghost" :disabled="busy" @click="decide(r, { action: 'dismiss' }, '已忽略')">忽略</button></div>
      </template>
      <template v-else-if="r.type === 'balance_diff'">
        <p class="small num">{{ accountName(r.account_id) }}：實際 {{ money(r.detail.balance_minor ?? 0) }}，帳本 {{ money(r.detail.ledger_minor ?? 0) }}，差額 {{ money(r.detail.diff_minor ?? 0, true) }}</p>
        <p class="small muted">請檢查是否有漏記或重複的交易。補齊後重新登錄餘額，這項會自動消失。</p>
        <button class="btn ghost block" :disabled="busy" @click="decide(r, { action: 'dismiss' }, '已標記查明')">已查明，不再提醒</button>
      </template>
      <template v-else>
        <p class="small muted">這筆會保留但不計入總額。</p>
        <button class="btn ghost block" :disabled="busy" @click="decide(r, { action: 'dismiss' }, '已取消這筆')">取消這筆</button>
      </template>
    </section>
  </main>
</template>
