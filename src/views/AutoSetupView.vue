<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBook } from '../composables/useBook'
import { useInstall } from '../composables/useInstall'
import { useLive } from '../composables/useLive'
import { db } from '../db/schema'
import type { Book } from '../db/types'
import { connectInbox, disconnectInbox, getInbox, type Inbox } from '../io/inbox'
import { errorText, syncAvailable } from '../sync/api'
import { syncNow } from '../sync/runner'
import { autoBook } from '../io/autoBook'
import { useUi } from '../stores/ui'
import { applyPicks, BANK_IDS, findOwn, formatLast4, parseLast4, PAYS } from '../io/autoSetup'
import { getPayLinks, previewNotification, setPayLinks, type Preview } from '../io/notifyImport'
import { BANKS } from '../icons'
import CatIcon from '../components/CatIcon.vue'
import NotifyLog from '../components/NotifyLog.vue'
import TopBar from '../components/TopBar.vue'

const ui = useUi()
const router = useRouter()
const { bookId, accounts, currency } = useBook()
const { ios, standalone } = useInstall()

// 只能選個人帳本，私人通知不會進共用帳本
const ownBooks = useLive<Book[]>(async () => {
  const shared = new Set((await db.shares.toArray()).map((s) => s.bookId))
  return (await db.books.orderBy('sortOrder').toArray()).filter((b) => !shared.has(b.id))
}, [])
function pickBook(id: string) {
  ui.setBook(id)
  ui.setAutoBook(id)
}
onMounted(async () => pickBook(await autoBook(ui)))

const STEPS = ['銀行', '支付', '捷徑', '通知', '試讀']
const step = ref(0)

// ---- 1 銀行與信用卡
interface Pick { deposit: boolean; card: boolean; last4: string }
const banks = reactive<Record<string, Pick>>({})
const pays = ref<string[]>([])
const links = ref<Record<string, string>>({})
let filled = ''
watch(accounts, async (list) => {
  // 已經有的帳戶先勾好；之後帳戶更新不覆蓋使用者正在改的選擇
  if (!list.length || filled === bookId.value) return
  filled = bookId.value
  for (const id of Object.keys(banks)) delete banks[id]
  for (const id of BANK_IDS) {
    const cards = findOwn(list, BANKS[id].name, 'credit')
    const deposit = findOwn(list, BANKS[id].name, 'bank').length > 0
    if (deposit || cards.length) banks[id] = { deposit, card: cards.length > 0, last4: cards.map((c) => c.last4).filter(Boolean).join(', ') }
  }
  pays.value = PAYS.filter((p) => findOwn(list, p.name, 'ewallet').length).map((p) => p.name)
  links.value = { ...(await getPayLinks(bookId.value)) }
}, { immediate: true })

function toggleBank(id: string) {
  if (banks[id]) delete banks[id]
  else banks[id] = { deposit: true, card: false, last4: '' }
}
function typeLast4(b: Pick, e: Event) {
  const el = e.target as HTMLInputElement
  el.value = b.last4 = formatLast4(el.value)
}
function togglePay(name: string) {
  pays.value = pays.value.includes(name) ? pays.value.filter((p) => p !== name) : [...pays.value, name]
}

// ---- 2 支付工具從哪裡扣款
const wallets = computed(() => accounts.value.filter((a) => a.type === 'ewallet' && !a.archived))
const sources = computed(() => accounts.value.filter((a) => ['credit', 'bank'].includes(a.type) && !a.archived))

async function applyBanks() {
  const picks = []
  for (const [bankId, b] of Object.entries(banks)) {
    const last4 = b.card ? parseLast4(b.last4) : []
    if (!last4) return ui.notify(`${BANKS[bankId].name}的末四碼要是 4 位數字`)
    picks.push({ bankId, deposit: b.deposit, cards: b.card ? (last4.length ? last4 : ['']) : [] })
  }
  const n = await applyPicks(bookId.value, currency.value, picks, [])
  if (n) ui.notify(`已設定 ${n} 個帳戶`)
  step.value = 1
}
async function choosePay(name: string) {
  togglePay(name)
  if (pays.value.includes(name)) await applyPicks(bookId.value, currency.value, [], [name])
}
async function applyPays() {
  const live = new Set(sources.value.map((a) => a.id))
  links.value = Object.fromEntries(Object.entries(links.value).filter(([, to]) => live.has(to)))
  await setPayLinks(bookId.value, links.value)
  step.value = 2
}

// ---- 3 捷徑
const shortcutUrl = new URL('tuntun-auto.shortcut', location.href.split('#')[0]).href
async function copyLink() {
  try {
    await navigator.clipboard.writeText(shortcutUrl)
    ui.notify('已複製連結')
  } catch {
    ui.notify('無法複製，請長按連結')
  }
}

// 背景收件匣：捷徑不用打開 App 就能把通知送來
const inbox = useLive<Inbox | null>(getInbox, null)
const busy = ref(false)
async function guard(f: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  try {
    await f()
  } catch (e) {
    ui.notify(errorText(e))
  } finally {
    busy.value = false
  }
}
const connect = () => guard(connectInbox)
const disconnect = () => guard(async () => {
  await disconnectInbox()
  ui.notify('已中斷，捷徑不會再送通知過來')
})
async function copyCode() {
  try {
    await navigator.clipboard.writeText(inbox.value!.code)
    ui.notify('已複製連線碼')
  } catch {
    ui.notify('無法複製，請長按連線碼')
  }
}
const when = (t: number) => new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
// 等測試通知時查快一點，離開這一步就停
let timer: ReturnType<typeof setInterval> | undefined
watch(step, (s) => {
  clearInterval(timer)
  if (s === 3) timer = setInterval(() => document.visibilityState === 'visible' && syncNow(), 4000)
})
onUnmounted(() => clearInterval(timer))

// ---- 5 試讀
const sample = ref('')
const preview = ref<Preview | null>(null)
const example = computed(() => {
  const card = sources.value.find((a) => a.type === 'credit') ?? sources.value[0]
  return card ? `${card.name}${card.last4 && !card.name.includes(card.last4) ? ` 末四碼${card.last4}` : ''} 在全聯消費100元` : ''
})
async function test() {
  preview.value = sample.value.trim() ? await previewNotification(sample.value, bookId.value) : null
}
const KIND = { expense: '支出', income: '收入', transfer: '轉帳', adjust: '' }

function finish() {
  ui.setAutoSetup('done')
  ui.notify('設定完成')
  router.replace('/')
}
</script>

<template>
  <main class="page no-nav">
    <TopBar title="設定自動記帳" back />
    <ol class="steps" aria-label="設定步驟">
      <li v-for="(s, i) in STEPS" :key="s" :class="{ on: i === step, past: i < step }" :aria-current="i === step ? 'step' : undefined">
        <button :disabled="i > step" @click="step = i">{{ s }}</button>
      </li>
    </ol>

    <template v-if="step === 0">
      <div v-if="ownBooks.length > 1" class="list">
        <div class="field">
          <label>記到哪本</label>
          <select :value="bookId" aria-label="記到哪本帳本" @change="pickBook(($event.target as HTMLSelectElement).value)">
            <option v-for="b in ownBooks" :key="b.id" :value="b.id">{{ b.name }}</option>
          </select>
        </div>
      </div>
      <NotifyLog v-if="inbox" />
      <h2>你用哪些銀行？</h2>
      <p class="help">收到通知時，會依銀行名稱和末四碼記到對的帳戶。已經有的帳戶不會重複建立。</p>
      <div class="chips">
        <button v-for="id in BANK_IDS" :key="id" class="chip" :class="{ on: banks[id] }" :aria-pressed="!!banks[id]" @click="toggleBank(id)">{{ BANKS[id].name }}</button>
      </div>
      <div v-for="(b, id) in banks" :key="id" class="list pick">
        <div class="field head"><CatIcon :icon="`svg:${id}`" :color="BANKS[id].color" :size="32" /><b>{{ BANKS[id].name }}</b></div>
        <div class="field"><label class="grow">存款帳戶</label><input v-model="b.deposit" type="checkbox" class="switch" :aria-label="`${BANKS[id].name}存款帳戶`" /></div>
        <div class="field"><label class="grow">信用卡</label><input v-model="b.card" type="checkbox" class="switch" :aria-label="`${BANKS[id].name}信用卡`" /></div>
        <div v-if="b.card" class="field">
          <label>末四碼</label>
          <input :value="b.last4" inputmode="numeric" placeholder="多張就接著輸入" @input="typeLast4(b, $event)" :aria-label="`${BANKS[id].name}信用卡末四碼`" />
        </div>
      </div>
      <p class="help">同一家銀行只有一張卡時，末四碼可以不填；有多張就連續輸入，會自動分開。沒列出的銀行可以<RouterLink to="/accounts/new">自己新增帳戶</RouterLink>，名稱要包含銀行名。</p>
      <button class="btn block" @click="applyBanks">下一步</button>
    </template>

    <template v-else-if="step === 1">
      <h2>有用行動支付嗎？</h2>
      <p class="help">選擇付款時實際從哪裡扣錢，LINE Pay 和銀行同時通知時才會合併成一筆。</p>
      <div class="chips">
        <button v-for="p in PAYS" :key="p.name" class="chip" :class="{ on: pays.includes(p.name) }" :aria-pressed="pays.includes(p.name)" @click="choosePay(p.name)">{{ p.name }}</button>
      </div>
      <div v-if="wallets.length" class="list pick">
        <div v-for="w in wallets" :key="w.id" class="field">
          <label>{{ w.name }}</label>
          <select v-model="links[w.id]" :aria-label="`${w.name}扣款來源`">
            <option :value="undefined">自己的餘額</option>
            <option v-for="a in sources" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
        </div>
      </div>
      <button class="btn block" @click="applyPays">{{ wallets.length ? '下一步' : '沒有用，下一步' }}</button>
    </template>

    <template v-else-if="step === 2">
      <h2>加入捷徑</h2>
      <p v-if="!ios" class="banner pending">自動讀取通知需要 iPhone（iOS 27 以上）。其他裝置可以在「記一筆」用「貼上通知」。</p>
      <p v-else-if="!standalone" class="banner pending">請先把囤囤帳加到主畫面，再從主畫面版做這個設定。Safari 裡的帳目和主畫面版是分開的。</p>
      <p class="help">捷徑會在背景把付款通知送過來，不用一則一則打開囤囤帳。打開 App 時會一次全部記好。</p>
      <p v-if="!syncAvailable" class="banner pending">這個版本沒有設定同步服務，不能使用背景記帳。</p>
      <template v-else-if="!inbox || inbox.error">
        <p v-if="inbox?.error" class="banner pending">{{ inbox.error }}</p>
        <div class="card small">聊天和驗證碼在手機上就會被略過。付款通知會經由囤囤帳的同步服務送來，收到後立刻加密，只有這支手機解得開，取走就刪除。</div>
        <button class="btn block" :disabled="busy" @click="connect">{{ busy ? '連線中…' : '同意並建立連線' }}</button>
      </template>
      <template v-else>
        <ol class="how">
          <li>先複製連線碼。它只能把通知送進來，不能讀你的帳，但也不要給別人。</li>
          <li>以前加過舊版的話，把舊的「囤囤帳自動記帳」刪掉。</li>
          <li>下載捷徑並打開，按「加入捷徑」，<b>貼上連線碼</b>。</li>
          <li>選<b>會通知你付款的 App</b>，例如銀行、LINE Pay、街口；要讀刷卡簡訊就加「訊息」。</li>
        </ol>
        <button class="btn block" @click="copyCode">1. 複製連線碼</button>
        <p class="code">{{ inbox.code }}</p>
        <a class="btn block" :href="shortcutUrl" target="_blank" rel="noopener" download="囤囤帳自動記帳.shortcut">2. 取得捷徑</a>
        <button class="btn ghost block" @click="copyLink">下載不了？複製連結改用 Safari 開啟</button>
        <button class="btn block" @click="step = 3">已加入，下一步</button>
        <button class="link" :disabled="busy" @click="disconnect">中斷連線並刪除還沒取走的通知</button>
      </template>
    </template>

    <template v-else-if="step === 3">
      <h2>測試並打開自動化</h2>
      <ol class="how">
        <li>在捷徑 App 點「囤囤帳自動記帳」按 ▶，再按「完成」。問到網路連線時選「<b>一律允許</b>」，沒選的話背景會送不出來。</li>
        <li>回到這裡，下面會顯示「捷徑已連上」。測試不會記帳。</li>
        <li>到捷徑 App 的「<b>自動化</b>」分頁，點「收到通知」，打開開關並選「<b>立即執行</b>」。</li>
        <li>確認 App 清單裡有你選的 App。之後用「+」加 App，也要回頭看<b>原本的還在不在</b>。</li>
      </ol>
      <div class="card" role="status">
        <b>{{ inbox?.testedAt ? '✅ 捷徑已連上' : '⏳ 等待測試…' }}</b>
        <p v-if="inbox?.lastAt" class="small muted">上次收到：{{ when(inbox.lastAt) }}</p>
      </div>
      <NotifyLog />
      <div class="list">
        <div class="row"><span class="emoji">✅</span><span class="grow wrap">優先選銀行自己的 App，通知裡通常有金額。</span></div>
        <div class="row"><span class="emoji">⚠️</span><span class="grow wrap">LINE 的圖文通知常常只有一行摘要，沒有金額就讀不到。</span></div>
        <div class="row"><span class="emoji">📶</span><span class="grow wrap">送出時需要網路。帳目會在你打開囤囤帳時出現，日期是收到通知的時間。</span></div>
        <div class="row"><span class="emoji">☝️</span><span class="grow wrap">同一家銀行只選一個來源，App 和 LINE 的內容不同時可能會記兩次。</span></div>
      </div>
      <button class="btn block" @click="step = 4">下一步</button>
    </template>

    <template v-else>
      <h2>貼一則通知試讀</h2>
      <p class="help">貼上真的通知看看會怎麼記。這裡只是試讀，不會記帳。</p>
      <textarea v-model="sample" rows="5" placeholder="貼上銀行或 LINE Pay 的通知文字" aria-label="通知文字" @input="preview = null" />
      <button v-if="example && !sample" class="link" @click="sample = example">用範例試試</button>
      <button class="btn ghost block" :disabled="!sample.trim()" @click="test">試讀</button>
      <div v-if="preview" class="card result" role="status">
        <template v-if="preview.tx">
          <b>會這樣記：{{ preview.message }}</b>
          <p class="small muted">{{ KIND[preview.tx.kind] }} · {{ preview.tx.date }} {{ preview.tx.time }} · {{ preview.tx.note }}</p>
        </template>
        <template v-else>
          <b>{{ preview.status === 'skipped' ? '不會記帳' : '會請你補資料' }}</b>
          <p class="small muted">{{ preview.message }}</p>
        </template>
      </div>
      <button class="btn block" @click="finish">完成</button>
    </template>
  </main>
</template>

<style scoped>
h2 { font-size: 1.125rem; margin: 4px 4px 2px; }
.steps { display: flex; gap: 6px; list-style: none; margin: 0 0 16px; padding: 0; }
.steps li { flex: 1; border-top: 3px solid var(--border); }
.steps li.on, .steps li.past { border-color: var(--accent); }
.steps button { width: 100%; border: 0; background: transparent; color: var(--muted); font-size: 0.75rem; padding: 8px 0; }
.steps .on button { color: var(--text); font-weight: 600; }
.chips { margin: 10px 0 14px; }
.chip { min-height: 40px; }
.pick .head { background: var(--surface-2); }
.how { margin: 8px 0 16px; padding-left: 24px; font-size: 0.9375rem; line-height: 1.7; }
.wrap { font-size: 0.875rem; line-height: 1.5; }
.btn { display: block; box-sizing: border-box; margin-top: 10px; text-align: center; text-decoration: none; }
textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 14px; background: var(--surface); color: var(--text); padding: 12px; font: inherit; }
.result { margin-top: 12px; }
.result p { margin: 4px 0 0; }
.link { border: 0; background: transparent; color: var(--accent); padding: 8px 4px; font-size: 0.875rem; }
.code { margin: 6px 4px 0; font-size: 0.75rem; color: var(--muted); overflow-wrap: anywhere; user-select: all; -webkit-user-select: all; }
.card p { margin: 4px 0 0; }
</style>
