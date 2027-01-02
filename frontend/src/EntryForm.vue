<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import Sheet from '../../src/components/Sheet.vue'
import type { Account, NewTxn } from './api'
import { addTransaction, message, notify, state } from './store'
import { KIND, nowLocal, parseTwd, parseTwdOrZero, rfc3339 } from './format'

const emit = defineEmits<{ close: [] }>()
type K = 'expense' | 'income' | 'card_purchase' | 'card_payment' | 'withdrawal' | 'transfer'
const KINDS: K[] = ['expense', 'income', 'card_purchase', 'card_payment', 'withdrawal', 'transfer']
// 每種交易可用的帳戶類型：從哪裡、到哪裡
const RULE: Record<K, [Account['type'][], Account['type'][] | null]> = {
  expense: [['cash', 'bank'], null],
  income: [['bank', 'cash'], null],
  card_purchase: [['card'], null],
  card_payment: [['bank', 'cash'], ['card']],
  withdrawal: [['bank'], ['cash']],
  transfer: [['bank', 'cash', 'investment'], ['bank', 'cash', 'investment']],
}
const f = reactive({ kind: 'expense' as K, amount: '', fee: '', account: '', counter: '', category: '', merchant: '', note: '', at: nowLocal() })
const error = ref('')
const busy = ref(false)
const pick = (types: Account['type'][]) => types.flatMap((t) => state.accounts.filter((a) => a.type === t))
const from = computed(() => pick(RULE[f.kind][0]))
const to = computed(() => (RULE[f.kind][1] ? pick(RULE[f.kind][1]!).filter((a) => a.id !== f.account) : []))
const categories = computed(() => (RULE[f.kind][1] ? [] : state.categories.filter((c) => c.kind === (f.kind === 'income' ? 'income' : 'expense'))))
watch([() => f.kind, () => f.account], ([kind], [old]) => {
  // 換種類時改回該種類的預設帳戶，避免沿用現金去繳卡費
  if (kind !== old || !from.value.some((a) => a.id === f.account)) f.account = from.value[0]?.id ?? ''
  if (!to.value.some((a) => a.id === f.counter)) f.counter = to.value[0]?.id ?? ''
  if (!categories.value.some((c) => c.id === f.category)) f.category = ''
}, { immediate: true })

async function submit() {
  error.value = ''
  const amount = parseTwd(f.amount)
  const fee = parseTwdOrZero(f.fee)
  if (!amount) return (error.value = '請輸入整數金額')
  if (fee === null) return (error.value = '請輸入整數手續費')
  if (!f.account || (RULE[f.kind][1] && !f.counter)) return (error.value = '請先到「帳戶」新增需要的帳戶')
  const body: NewTxn = { kind: f.kind, account_id: f.account, amount_minor: amount, currency: 'TWD', occurred_at: rfc3339(f.at) }
  if (RULE[f.kind][1]) {
    body.counter_account_id = f.counter
    if (fee) body.fee_minor = fee
  } else {
    if (f.category) body.category_id = f.category
    if (f.merchant.trim()) body.merchant = f.merchant.trim()
  }
  if (f.note.trim()) body.note = f.note.trim()
  busy.value = true
  try {
    notify((await addTransaction(body)) ? '已記好' : '已存在這台裝置，連線後會自動同步')
    emit('close')
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Sheet title="記一筆" @close="emit('close')">
    <form @submit.prevent="submit">
      <div class="chips"><button v-for="k in KINDS" :key="k" type="button" :class="{ on: f.kind === k }" @click="f.kind = k">{{ KIND[k] }}</button></div>
      <div class="field"><label for="f-amt">金額</label><input id="f-amt" v-model="f.amount" inputmode="numeric" autocomplete="off" placeholder="0" /></div>
      <div class="field"><label for="f-from">{{ RULE[f.kind][1] ? '從' : '帳戶' }}</label><select id="f-from" v-model="f.account"><option v-for="a in from" :key="a.id" :value="a.id">{{ a.name }}</option></select></div>
      <template v-if="RULE[f.kind][1]">
        <div class="field"><label for="f-to">到</label><select id="f-to" v-model="f.counter"><option v-for="a in to" :key="a.id" :value="a.id">{{ a.name }}</option></select></div>
        <div class="field"><label for="f-fee">手續費</label><input id="f-fee" v-model="f.fee" inputmode="numeric" autocomplete="off" placeholder="0" /></div>
      </template>
      <template v-else>
        <div class="field"><label for="f-shop">{{ f.kind === 'income' ? '來源' : '商家' }}</label><input id="f-shop" v-model="f.merchant" maxlength="100" placeholder="選填" /></div>
        <div class="field"><label for="f-cat">分類</label><select id="f-cat" v-model="f.category"><option value="">自動（同商家上次的分類）</option><option v-for="c in categories" :key="c.id" :value="c.id">{{ c.name }}</option></select></div>
      </template>
      <div class="field"><label for="f-at">時間</label><input id="f-at" v-model="f.at" type="datetime-local" required /></div>
      <div class="field"><label for="f-note">備註</label><input id="f-note" v-model="f.note" maxlength="500" placeholder="選填" /></div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy">{{ busy ? '儲存中…' : '儲存' }}</button>
    </form>
  </Sheet>
</template>
