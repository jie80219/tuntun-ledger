<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import TopBar from '../components/TopBar.vue'
import Sheet from '../components/Sheet.vue'
import { useUi } from '../stores/ui'
import { today } from '../domain/dates'
import { CURRENCIES, formatMoney } from '../domain/money'
import { LedgerError, makeLedger, moveLines, parseAmount, type LedgerAccount, type LedgerEntry } from '../ledger/client'

const ui = useUi()
const api = makeLedger()
const config = ref(api.config())
const pending = ref(api.hasPending())
const accounts = ref<LedgerAccount[]>([])
const entries = ref<LedgerEntry[]>([])
const more = ref(false)
const busy = ref(false)
const error = ref('')
const sheet = ref<'entry' | 'account' | 'reverse' | 'disconnect' | null>(null)
const target = ref<LedgerEntry | null>(null)

const login = reactive({ url: '', token: '' })
const form = reactive({ type: 'expense' as 'expense' | 'income' | 'transfer', amount: '', account: '', other: '', date: today(), note: '' })
const acc = reactive({ name: '', kind: 'asset' as 'asset' | 'liability' | 'expense' | 'income', currency: 'TWD', opening: '' })

const money = computed(() => accounts.value.filter((a) => (a.kind === 'asset' || a.kind === 'liability') && !a.archived))
const byId = computed(() => new Map(accounts.value.map((a) => [a.id, a])))
const source = computed(() => byId.value.get(form.account))
const others = computed(() =>
  form.type === 'transfer'
    ? money.value.filter((a) => a.id !== form.account && a.currency === source.value?.currency)
    : accounts.value.filter((a) => a.kind === form.type && !a.archived),
)
const totals = computed(() => {
  const m = new Map<string, number>()
  for (const a of money.value) m.set(a.currency!, (m.get(a.currency!) ?? 0) + (a.balances[0]?.amount ?? 0))
  return [...m]
})

async function run(job: () => Promise<unknown>, done = '') {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await job()
    sheet.value = null
    if (done) ui.notify(done)
  } catch (e) {
    error.value = e instanceof LedgerError ? e.message : '發生錯誤，請再試一次'
    // 結果不明時收起表單，改由「重送」處理，避免使用者再記一次
    if (api.hasPending()) sheet.value = null
  } finally {
    pending.value = api.hasPending()
    busy.value = false
  }
}
async function reload() {
  const [a, e] = await Promise.all([api.accounts(), api.entries()])
  accounts.value = a
  entries.value = e
  more.value = e.length === 50
}
/** 寫入成功後重新整理失敗，不能讓使用者以為沒記到 */
const save = (write: () => Promise<unknown>, done: string) =>
  run(async () => {
    await write()
    ui.notify(done)
    await reload().catch(() => ui.notify('已記好，但畫面更新失敗，請重新整理'))
  })

const connect = () =>
  run(async () => {
    await api.connect(login.url, login.token)
    config.value = api.config()
    login.token = ''
    await reload()
  }, '已連接')
const refresh = () =>
  run(async () => {
    if (await api.flush()) ui.notify('上一筆已送達')
    await reload()
  })
const loadMore = () =>
  run(async () => {
    const e = await api.entries(entries.value.at(-1)?.seq)
    entries.value.push(...e)
    more.value = e.length === 50
  })
function disconnect() {
  api.disconnect()
  config.value = null
  pending.value = false
  accounts.value = []
  entries.value = []
  sheet.value = null
}

function openEntry() {
  error.value = ''
  Object.assign(form, { amount: '', note: '', date: today() })
  if (!money.value.some((a) => a.id === form.account)) form.account = money.value[0]?.id ?? ''
  pickOther()
  sheet.value = 'entry'
}
function pickOther() {
  if (!others.value.some((a) => a.id === form.other)) form.other = others.value[0]?.id ?? ''
}
function setType(t: typeof form.type) {
  form.type = t
  pickOther()
}
function submitEntry() {
  const cur = source.value?.currency
  if (!cur || !form.other) return (error.value = '請先選擇帳戶和分類')
  const amount = parseAmount(form.amount, cur)
  if (!amount) return (error.value = '請輸入正確的金額')
  const lines = form.type === 'income' ? moveLines(form.other, form.account, amount) : moveLines(form.account, form.other, amount)
  save(() => api.addEntry({ date: form.date, currency: cur, note: form.note.trim(), lines }), '已記好')
}
function openAccount() {
  error.value = ''
  Object.assign(acc, { name: '', opening: '' })
  sheet.value = 'account'
}
function submitAccount() {
  const real = acc.kind === 'asset' || acc.kind === 'liability'
  let opening = 0
  if (real && acc.opening.trim() && !/^0+(\.0+)?$/.test(acc.opening.trim())) {
    const n = parseAmount(acc.opening, acc.currency)
    if (!n) return (error.value = '請輸入正確的金額')
    opening = acc.kind === 'liability' ? -n : n
  }
  save(() => api.addAccount({ name: acc.name.trim(), kind: acc.kind, currency: real ? acc.currency : null, opening_balance: opening, opening_date: today() }), '已新增')
}
function askReverse(e: LedgerEntry) {
  if (e.reverses || e.reversed_by) return
  error.value = ''
  target.value = e
  sheet.value = 'reverse'
}

/** 畫面上的一筆帳：標題、帳戶，以及對自己資產的影響 */
function describe(e: LedgerEntry) {
  const own = e.lines.filter((l) => ['asset', 'liability'].includes(byId.value.get(l.account_id)?.kind ?? ''))
  const rest = e.lines.filter((l) => !own.includes(l))
  const names = (ls: typeof own) => ls.map((l) => byId.value.get(l.account_id)?.name ?? '').join('、')
  if (!rest.length) {
    const from = own.filter((l) => l.amount < 0)
    const to = own.filter((l) => l.amount > 0)
    return { title: '轉帳', sub: `${names(from)} → ${names(to)}`, amount: to.reduce((s, l) => s + l.amount, 0), sign: false }
  }
  return { title: names(rest), sub: names(own), amount: own.reduce((s, l) => s + l.amount, 0), sign: true }
}

onMounted(() => config.value && refresh())
</script>

<template>
  <main class="page no-nav">
    <TopBar title="我的伺服器" back>
      <button v-if="config" class="icon-btn" aria-label="重新整理" :disabled="busy" @click="refresh">↻</button>
    </TopBar>

    <p v-if="error && !sheet" class="error" role="alert">{{ error }}</p>

    <template v-if="!config">
      <p class="help" style="margin-top: 8px">連接你自己架設的囤囤帳伺服器。這裡的帳和手機裡的帳本分開，原本的帳目不會上傳，也不會更動。</p>
      <form @submit.prevent="connect">
        <div class="list">
          <div class="field"><label for="sv-url">伺服器網址</label><input id="sv-url" v-model="login.url" type="url" inputmode="url" autocapitalize="off" placeholder="https://" required /></div>
          <div class="field"><label for="sv-token">存取金鑰</label><input id="sv-token" v-model="login.token" type="password" autocomplete="off" required /></div>
        </div>
        <button class="btn block" :disabled="busy">{{ busy ? '連接中…' : '連接' }}</button>
      </form>
    </template>

    <template v-else>
      <div v-if="pending" class="banner pending">
        <span class="grow small">有一筆還不確定是否送達。重送不會重複記帳。</span>
        <button class="btn" :disabled="busy" @click="refresh">重送</button>
      </div>

      <div class="card">
        <div class="small muted">淨資產</div>
        <div v-for="[c, n] in totals" :key="c" class="total num">{{ formatMoney(n, c) }}</div>
      </div>
      <button class="btn block" :disabled="busy || pending || !money.length" @click="openEntry">記一筆</button>

      <div class="section-label">帳戶</div>
      <div class="list">
        <div v-for="a in money" :key="a.id" class="row">
          <span class="grow">{{ a.name }}<div class="sub">{{ a.kind === 'asset' ? '資產' : '負債' }} · {{ a.currency }}</div></span>
          <span class="num" :class="{ expense: (a.balances[0]?.amount ?? 0) < 0 }">{{ formatMoney(a.balances[0]?.amount ?? 0, a.currency!) }}</span>
        </div>
        <button class="row" :disabled="busy || pending" @click="openAccount"><span class="grow">新增帳戶或分類</span><span class="chev">›</span></button>
      </div>

      <div class="section-label">最近記錄</div>
      <div v-if="entries.length" class="list">
        <button v-for="e in entries" :key="e.id" class="row" :class="{ void: e.reverses || e.reversed_by }" :disabled="busy || pending || !!e.reverses || !!e.reversed_by" @click="askReverse(e)">
          <span class="grow">{{ describe(e).title }}<span v-if="e.reverses" class="badge">沖銷</span><span v-else-if="e.reversed_by" class="badge">已沖銷</span>
            <div class="sub">{{ e.date }} · {{ describe(e).sub }}{{ e.note && e.note !== describe(e).title ? ` · ${e.note}` : '' }}</div>
          </span>
          <span class="num">{{ formatMoney(describe(e).amount, e.currency, { sign: describe(e).sign }) }}</span>
        </button>
      </div>
      <p v-else class="empty">{{ busy ? '讀取中…' : '還沒有記錄' }}</p>
      <button v-if="more" class="btn ghost block" :disabled="busy" @click="loadMore">載入更多</button>

      <button class="btn danger block" style="margin-top: 20px" @click="sheet = 'disconnect'">中斷連接</button>
      <p class="help" style="text-align: center">{{ config.url }}</p>
    </template>

    <Sheet v-if="sheet === 'entry'" title="記一筆" @close="sheet = null">
      <form @submit.prevent="submitEntry">
        <div class="seg">
          <button type="button" :class="{ on: form.type === 'expense' }" @click="setType('expense')">支出</button>
          <button type="button" :class="{ on: form.type === 'income' }" @click="setType('income')">收入</button>
          <button type="button" :class="{ on: form.type === 'transfer' }" @click="setType('transfer')">轉帳</button>
        </div>
        <div class="field"><label for="sv-amt">金額</label><input id="sv-amt" v-model="form.amount" inputmode="decimal" autocomplete="off" placeholder="0" /></div>
        <div class="field"><label for="sv-acc">{{ form.type === 'transfer' ? '轉出帳戶' : '帳戶' }}</label>
          <select id="sv-acc" v-model="form.account" @change="pickOther"><option v-for="a in money" :key="a.id" :value="a.id">{{ a.name }}（{{ a.currency }}）</option></select></div>
        <div class="field"><label for="sv-oth">{{ form.type === 'transfer' ? '轉入帳戶' : '分類' }}</label>
          <select id="sv-oth" v-model="form.other"><option v-if="!others.length" value="">沒有可選的項目</option><option v-for="a in others" :key="a.id" :value="a.id">{{ a.name }}</option></select></div>
        <div class="field"><label for="sv-date">日期</label><input id="sv-date" v-model="form.date" type="date" required /></div>
        <div class="field"><label for="sv-note">備註</label><input id="sv-note" v-model="form.note" maxlength="500" /></div>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="btn block" :disabled="busy">{{ busy ? '儲存中…' : '儲存' }}</button>
      </form>
    </Sheet>

    <Sheet v-if="sheet === 'account'" title="新增帳戶或分類" @close="sheet = null">
      <form @submit.prevent="submitAccount">
        <div class="field"><label for="sv-kind">類型</label>
          <select id="sv-kind" v-model="acc.kind"><option value="asset">資產（銀行、現金）</option><option value="liability">負債（信用卡、貸款）</option><option value="expense">支出分類</option><option value="income">收入分類</option></select></div>
        <div class="field"><label for="sv-name">名稱</label><input id="sv-name" v-model="acc.name" maxlength="50" required /></div>
        <template v-if="acc.kind === 'asset' || acc.kind === 'liability'">
          <div class="field"><label for="sv-cur">幣別</label><select id="sv-cur" v-model="acc.currency"><option v-for="c in CURRENCIES" :key="c.code" :value="c.code">{{ c.name }}</option></select></div>
          <div class="field"><label for="sv-open">{{ acc.kind === 'asset' ? '目前餘額' : '目前欠款' }}</label><input id="sv-open" v-model="acc.opening" inputmode="decimal" autocomplete="off" placeholder="0" /></div>
        </template>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="btn block" :disabled="busy">新增</button>
      </form>
    </Sheet>

    <Sheet v-if="sheet === 'reverse' && target" title="沖銷這筆帳？" @close="sheet = null">
      <p>{{ target.date }} {{ describe(target).title }} {{ formatMoney(Math.abs(describe(target).amount), target.currency) }}</p>
      <p class="small muted">會新增一筆相反的記錄，把金額抵銷。原本的記錄會保留，沖銷後無法復原。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="save(() => api.reverse(target!.id), '已沖銷')">沖銷</button>
    </Sheet>

    <Sheet v-if="sheet === 'disconnect'" title="中斷連接？" @close="sheet = null">
      <p class="small muted">伺服器上的帳會保留，這台裝置會忘記網址和金鑰。</p>
      <p v-if="pending" class="error">還有一筆不確定是否送達，中斷後就無法重送。</p>
      <button class="btn block" @click="disconnect">中斷連接</button>
    </Sheet>
  </main>
</template>

<style scoped>
.total { font-size: 1.75rem; font-weight: 700; }
.error { color: var(--expense); font-size: 0.875rem; margin: 10px 4px; }
.void { opacity: 0.55; }
.badge { margin-left: 6px; }
form .btn.block { margin-top: 12px; }
</style>
