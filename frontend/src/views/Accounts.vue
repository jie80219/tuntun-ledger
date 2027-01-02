<script setup lang="ts">
import { reactive, ref } from 'vue'
import Sheet from '../../../src/components/Sheet.vue'
import { post, type Account } from '../api'
import { message, notify, state, sync } from '../store'
import { TYPE, money, nowLocal, parseTwdOrZero, rfc3339, showTime } from '../format'
import SyncBanner from '../SyncBanner.vue'

const sheet = ref<'new' | 'snapshot' | null>(null)
const target = ref<Account | null>(null)
const f = reactive({ name: '', type: 'bank' as Account['type'], amount: '', at: nowLocal() })
const error = ref('')
const busy = ref(false)

function open(name: 'new' | 'snapshot', a: Account | null = null) {
  Object.assign(f, { name: '', amount: '', at: nowLocal(), type: a?.type ?? 'bank' })
  target.value = a
  error.value = ''
  sheet.value = name
}
async function submit() {
  const n = parseTwdOrZero(f.amount)
  if (n === null || (sheet.value === 'snapshot' && !f.amount.trim())) return (error.value = '請輸入整數金額')
  const minor = f.type === 'card' ? 0 - n : n
  const at = rfc3339(f.at)
  busy.value = true
  error.value = ''
  try {
    if (sheet.value === 'new') {
      await post('/accounts', { name: f.name.trim(), type: f.type, opening_balance_minor: minor, opening_at: at })
      notify('已新增帳戶')
    } else {
      const r = await post<{ diff_minor: number }>('/balances', { account_id: target.value!.id, balance_minor: minor, as_of: at })
      notify(r.diff_minor ? `差額 ${money(r.diff_minor, true)}，已加入待確認` : '與帳本相符')
    }
    sheet.value = null
    await sync(true)
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="page">
    <header class="topbar"><h1>帳戶</h1><button class="btn" @click="open('new')">新增</button></header>
    <SyncBanner />
    <div v-for="a in state.accounts" :key="a.id" class="card">
      <div style="display: flex; justify-content: space-between; gap: 12px"><b class="wrap">{{ a.name }}</b><span class="small muted">{{ TYPE[a.type] }}</span></div>
      <div class="pair num">
        <div class="small muted">{{ a.type === 'investment' ? '帳本值（取得成本）' : '帳本推算值' }}<b :class="{ expense: a.ledger_minor < 0 }">{{ state.online ? money(a.ledger_minor) : '離線' }}</b></div>
        <div class="small muted">{{ a.type === 'card' ? '銀行欠款快照' : '餘額快照' }}<b>{{ a.snapshot ? money(a.snapshot.balance_minor) : '尚未登錄' }}</b></div>
      </div>
      <p v-if="a.snapshot" class="small muted" style="margin: 8px 0 0">{{ showTime(a.snapshot.as_of) }} 快照，當時差額 {{ money(a.snapshot.diff_minor, true) }}</p>
      <button class="btn ghost block" style="margin-top: 12px" @click="open('snapshot', a)">登錄實際餘額</button>
    </div>
    <p v-if="!state.accounts.length" class="empty">還沒有帳戶</p>

    <Sheet v-if="sheet" :title="sheet === 'new' ? '新增帳戶' : `${target?.name}的實際餘額`" @close="sheet = null">
      <form @submit.prevent="submit">
        <template v-if="sheet === 'new'">
          <div class="field"><label for="a-type">類型</label><select id="a-type" v-model="f.type"><option v-for="(l, k) in TYPE" :key="k" :value="k">{{ l }}</option></select></div>
          <div class="field"><label for="a-name">名稱</label><input id="a-name" v-model="f.name" maxlength="50" required /></div>
        </template>
        <div class="field"><label for="a-amt">{{ f.type === 'card' ? '欠款' : '餘額' }}</label><input id="a-amt" v-model="f.amount" inputmode="numeric" autocomplete="off" placeholder="0" /></div>
        <div class="field"><label for="a-at">時間</label><input id="a-at" v-model="f.at" type="datetime-local" required /></div>
        <p v-if="sheet === 'snapshot'" class="small muted">只用來對帳，不會改動帳本。有差額時會加入待確認。</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="btn block" :disabled="busy">儲存</button>
      </form>
    </Sheet>
  </main>
</template>
