<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import TopBar from '../../../src/components/TopBar.vue'
import Sheet from '../../../src/components/Sheet.vue'
import { get, post, type Txn } from '../api'
import { categoryName, message, notify, state, sync } from '../store'
import { KIND, SOURCE, money, nowLocal, parseTwd, rfc3339, showTime } from '../format'
import TxRow from '../TxRow.vue'

interface Detail extends Omit<Txn, 'sources'> {
  sources: Array<{ event_id: string; source: string; external_id: string; received_at: string; matched_by: string; detachable: boolean; payload: { merchant?: string; occurred_at?: string; posted_on?: string } }>
  entries: Array<{ name: string; amount_minor: number }>
  related: Txn[]
  audit: Array<{ at: string; actor: string; action: string }>
}
const ACTION: Record<string, string> = { event: '收到事件', create: '手動新增', import_row: '匯入明細', match: '自動配對', confirm: '確認入帳', cancel: '取消', reverse: '沖銷', reclassify: '更正分類', split: '拆分來源', review: '處理待確認' }
const MATCHED: Record<string, string> = { origin: '原始來源', auto: '自動配對', user: '手動決定' }
const props = defineProps<{ id: string }>()
const router = useRouter()
const t = ref<Detail | null>(null)
const error = ref('')
const busy = ref(false)
const sheet = ref<'confirm' | 'cancel' | 'reverse' | 'category' | 'refund' | 'split' | null>(null)
const day = ref(nowLocal().slice(0, 10))
const category = ref('')
const refund = ref('')
const event = ref('')
const active = computed(() => !!t.value && !t.value.reversed_by && ['pending', 'posted'].includes(t.value.status))
const side = computed(() => state.categories.find((c) => c.id === t.value?.category_id)?.kind)
const canReverse = computed(() => active.value && t.value!.status === 'posted' && !['reversal', 'reclass'].includes(t.value!.kind))

watch([() => props.id, () => state.revision], async () => {
  try {
    t.value = await get<Detail>(`/transactions/${props.id}`)
    error.value = ''
  } catch (e) {
    error.value = message(e)
  }
}, { immediate: true })

function open(name: typeof sheet.value) {
  error.value = ''
  category.value = t.value?.category_id ?? ''
  sheet.value = name
}
async function act(path: string, body: unknown, done: string) {
  busy.value = true
  error.value = ''
  try {
    await post(path, body)
    sheet.value = null
    notify(done)
    await sync(true)
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
const run = (action: string, body: unknown, done: string) => act(`/transactions/${props.id}/${action}`, body, done)
async function split() {
  await run('split', { source_event_id: event.value }, '已拆開')
  if (!error.value) router.replace('/transactions')
}
function submitRefund() {
  const n = parseTwd(refund.value)
  if (!n || !t.value) return (error.value = '請輸入整數金額')
  act('/transactions', { kind: 'card_refund', account_id: t.value.account_id, amount_minor: n, currency: 'TWD', occurred_at: rfc3339(nowLocal()), merchant: t.value.merchant, related_id: props.id }, '已登記退款')
}
</script>

<template>
  <main class="page no-nav">
    <TopBar title="交易明細" back />
    <p v-if="error && !sheet" class="error" role="alert">{{ error }}</p>
    <template v-if="t">
      <div class="list"><div class="row"><TxRow :t="{ ...t, sources: [] }" /></div></div>
      <div class="list">
        <div class="field"><span class="label">種類</span>{{ KIND[t.kind] }}</div>
        <div class="field"><span class="label">交易時間</span>{{ showTime(t.occurred_at) }}</div>
        <div class="field"><span class="label">入帳日</span>{{ t.status === 'posted' ? t.posted_on : '尚未入帳' }}</div>
        <button v-if="active && side" class="row" @click="open('category')"><span class="label muted small" style="width: 84px">分類</span><span class="grow">{{ categoryName(t.category_id) }}</span><span class="chev">›</span></button>
        <div v-if="t.note" class="field"><span class="label">備註</span><span class="wrap">{{ t.note }}</span></div>
      </div>

      <RouterLink v-if="t.reviews" to="/reviews" class="banner pending"><span class="grow small">這筆有待確認事項</span><span class="chev">›</span></RouterLink>
      <div v-else-if="t.status === 'pending'" class="actions">
        <button class="btn" @click="open('confirm')">確認入帳</button>
        <button class="btn ghost" @click="open('cancel')">取消這筆</button>
      </div>

      <div class="section-label">來源</div>
      <div class="list">
        <div v-for="s in t.sources" :key="s.event_id" class="row">
          <span class="grow">{{ SOURCE[s.source] }}<span class="badge">{{ MATCHED[s.matched_by] }}</span>
            <div class="sub">{{ s.payload.merchant }} {{ s.source === 'manual' ? '' : s.external_id }}</div>
            <div class="sub">收到時間 {{ showTime(s.received_at) }}</div>
          </span>
          <button v-if="s.detachable" class="btn ghost" @click="event = s.event_id; open('split')">拆開</button>
        </div>
        <div v-if="!t.sources.length" class="row muted">由系統產生</div>
      </div>

      <template v-if="t.entries.length">
        <div class="section-label">分錄</div>
        <div class="list"><div v-for="(e, i) in t.entries" :key="i" class="row"><span class="grow">{{ e.amount_minor > 0 ? '借' : '貸' }}　{{ e.name }}</span><span class="num">{{ money(Math.abs(e.amount_minor)) }}</span></div></div>
      </template>
      <template v-if="t.related.length">
        <div class="section-label">相關交易</div>
        <div class="list"><RouterLink v-for="r in t.related" :key="r.id" :to="`/transactions/${r.id}`" class="row"><TxRow :t="r" /></RouterLink></div>
      </template>
      <template v-if="t.audit.length">
        <div class="section-label">處理紀錄</div>
        <div class="list"><div v-for="(a, i) in t.audit" :key="i" class="row"><span class="grow">{{ ACTION[a.action] ?? a.action }}</span><span class="small muted">{{ showTime(a.at) }}</span></div></div>
      </template>
      <div v-if="canReverse" class="actions">
        <button v-if="t.kind === 'card_purchase'" class="btn ghost" @click="open('refund')">登記退款</button>
        <button class="btn danger" @click="open('reverse')">沖銷</button>
      </div>
    </template>

    <Sheet v-if="sheet === 'confirm'" title="確認已入帳" @close="sheet = null">
      <div class="field"><label for="d-day">入帳日</label><input id="d-day" v-model="day" type="date" /></div>
      <p class="small muted">之後匯入的明細若相符，會併入這筆，不會重複計算。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="run('confirm', { posted_on: day }, '已入帳')">確認入帳</button>
    </Sheet>
    <Sheet v-if="sheet === 'cancel'" title="取消這筆待入帳？" @close="sheet = null">
      <p class="small muted">用於預授權取消或重複刷卡。不會產生分錄，取消後無法復原。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="run('cancel', {}, '已取消')">取消這筆</button>
    </Sheet>
    <Sheet v-if="sheet === 'reverse'" title="沖銷這筆交易？" @close="sheet = null">
      <p class="small muted">會新增一筆相反的分錄抵銷金額，原紀錄保留，沖銷後無法復原。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="run('reverse', {}, '已沖銷')">沖銷</button>
    </Sheet>
    <Sheet v-if="sheet === 'category'" title="更正分類" @close="sheet = null">
      <select v-model="category" style="width: 100%" aria-label="分類"><option v-for="c in state.categories.filter((c) => c.kind === side)" :key="c.id" :value="c.id">{{ c.name }}</option></select>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" style="margin-top: 12px" :disabled="busy" @click="run('category', { category_id: category }, '已更正分類')">儲存</button>
    </Sheet>
    <Sheet v-if="sheet === 'refund'" title="登記退款" @close="sheet = null">
      <form @submit.prevent="submitRefund">
        <div class="field"><label for="d-ref">退款金額</label><input id="d-ref" v-model="refund" inputmode="numeric" autocomplete="off" /></div>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="btn block" :disabled="busy">登記退款</button>
      </form>
    </Sheet>
    <Sheet v-if="sheet === 'split'" title="拆開這個來源？" @close="sheet = null">
      <p class="small muted">配對錯誤時使用。這個來源會變成另一筆獨立的交易。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="split">拆開</button>
    </Sheet>
  </main>
</template>
