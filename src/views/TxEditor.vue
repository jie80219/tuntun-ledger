<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { VueDraggable } from 'vue-draggable-plus'
import { useRoute, useRouter } from 'vue-router'
import { db } from '../db/schema'
import { plain } from '../db/factory'
import type { Book, Category, MerchantRule, Split, Transaction, TxKind } from '../db/types'
import { changedSince, confirmTx, deleteTx, reorder, saveCategory, saveEdit, saveTx } from '../db/repo'
import { getRules } from '../io/rules'
import { removeTodo } from '../io/notifyImport'
import { matchAccountByText, matchRuleCategory, parseNotifyText } from '../io/notifyParser'
import { useBook } from '../composables/useBook'
import { useLive } from '../composables/useLive'
import { useShare } from '../composables/useShare'
import { shareTx } from '../sync/share'
import { equalShares, isEqualSplit, resizeSplit } from '../domain/debts'
import { useUi } from '../stores/ui'
import { evaluate } from '../domain/calc'
import { today } from '../domain/dates'
import { CURRENCIES, convert, currency as cinfo, formatMoney, toMajor, toMinor } from '../domain/money'
import { getRate, type RateResult } from '../domain/fx'
import Keypad from '../components/Keypad.vue'
import Sheet from '../components/Sheet.vue'
import SplitSheet from '../components/SplitSheet.vue'
import TopBar from '../components/TopBar.vue'
import CatIcon from '../components/CatIcon.vue'
import { iconText } from '../icons'

const props = defineProps<{ id?: string }>()
const ui = useUi()
const route = useRoute()
const router = useRouter()
const { accounts, categories, categoryMap, accountMap, currency: bookCurrency } = useBook()
const { share, active, me, nameOf } = useShare()

const existing = ref<Transaction>()
const kind = ref<Exclude<TxKind, 'adjust'>>('expense')
const expr = ref('')
const valueEl = ref<HTMLElement>()
// 算式變長就縮字，並捲到最右邊讓最後輸入的數字永遠看得到
const valueSize = computed(() => (expr.value.length > 14 ? 'xs' : expr.value.length > 9 ? 'sm' : ''))
watch(expr, () => nextTick(() => valueEl.value && (valueEl.value.scrollLeft = valueEl.value.scrollWidth)))
const inputCurrency = ref('TWD')
const parentId = ref<string>()
const categoryId = ref<string>()
const manualCategory = ref(false)
const rules = ref<MerchantRule[]>([])
const autoMatched = ref(false)
const showPaste = ref(false)
const pasteText = ref('')
const notifyBanner = ref('')
const accountId = ref('')
const toAccountId = ref('')
// 轉帳是否顯示在首頁明細；新增時沿用上次選擇，編輯時照原本那筆
const inList = ref(ui.transferInList)
const toExpr = ref('') // 跨幣別轉帳的轉入金額
const date = ref(today())
const note = ref('')
const overrideExpr = ref('') // 外幣交易的實際入帳金額（可選）
const rate = ref<RateResult | null>(null)
const rateLoading = ref(false)
const showCurrency = ref(false)
const actualExpr = ref('') // 待確認交易的實際金額

const activeAccounts = computed(() => accounts.value.filter((a) => !a.archived || a.id === accountId.value || a.id === toAccountId.value))
// 轉帳只在現金、銀行、電子支付之間；信用卡繳款、證券等其他資產與載具補登不列入（編輯舊資料時保留原本選的）
const transferAccounts = computed(() =>
  activeAccounts.value.filter((a) => (a.includeInNetWorth && ['cash', 'bank', 'ewallet'].includes(a.type)) || a.id === accountId.value || a.id === toAccountId.value),
)
const account = computed(() => accountMap.value.get(accountId.value))
const toAccount = computed(() => accountMap.value.get(toAccountId.value))
const accCur = computed(() => account.value?.currency ?? 'TWD')
const isForeign = computed(() => kind.value !== 'transfer' && inputCurrency.value !== accCur.value)
const crossTransfer = computed(() => kind.value === 'transfer' && !!toAccount.value && toAccount.value.currency !== accCur.value)
const feeRate = computed(() => (kind.value === 'expense' ? account.value?.credit?.foreignFeeRate ?? 0 : 0))

const value = computed(() => Math.max(0, evaluate(expr.value)))
const minor = computed(() => toMinor(value.value, inputCurrency.value))
const converted = computed(() =>
  isForeign.value && rate.value ? convert(minor.value, inputCurrency.value, accCur.value, rate.value.rate, feeRate.value) : null,
)

// ---- 共用帳本的拆帳：沒特別設定時由我付、大家均分；金額改變時跟著調整
const splitSet = ref<{ amount: number; split?: Split } | null>(null)
const showSplit = ref(false)
const finalAmount = computed(() => {
  if (!isForeign.value) return minor.value
  return overrideExpr.value ? toMinor(Math.max(0, evaluate(overrideExpr.value)), accCur.value) : converted.value ?? 0
})
const canSplit = computed(() => !!share.value && kind.value === 'expense' && accCur.value === bookCurrency.value && (active.value.length > 1 || !!splitSet.value?.split))
const split = computed<Split | undefined>(() => {
  if (!canSplit.value || !finalAmount.value) return undefined
  const s = splitSet.value
  if (s) return s.split && resizeSplit(s.amount, finalAmount.value, s.split)
  if (existing.value || ui.noSplit.includes(ui.bookId)) return undefined
  return { payerId: me.value!, shares: equalShares(finalAmount.value, active.value.map((m) => m.id), me.value) }
})
const splitText = computed(() => {
  const s = split.value
  if (!finalAmount.value) return '先輸入金額'
  if (!s) return '不拆帳'
  return `${nameOf(s.payerId)}付，${isEqualSplit(finalAmount.value, s) ? `${s.shares.length} 人均分` : '自訂金額'}`
})
function setSplit(s: Split | undefined) {
  splitSet.value = { amount: finalAmount.value, split: s }
  if (!existing.value) ui.setNoSplit(ui.bookId, !s)
  showSplit.value = false
}
// 拆帳名單要包含已離開但還在這筆裡的人
const splitMembers = useLive(async () => (await db.members.where('bookId').equals(ui.bookId).toArray()), [], [() => ui.bookId])
const splitPeople = computed(() => splitMembers.value.filter((m) => m.active || split.value?.payerId === m.id || split.value?.shares.some((s) => s.memberId === m.id)))

// ---- 個人帳本的支出分享到共用帳本
const sharedBooks = useLive<Book[]>(async () => (await db.books.bulkGet((await db.shares.toCollection().primaryKeys()) as string[])).filter((b): b is Book => !!b), [])
const shareTargets = computed(() => (existing.value?.kind === 'expense' && !share.value ? sharedBooks.value.filter((b) => b.currency === accCur.value) : []))
async function shareOut(b: Book) {
  try {
    const r = await shareTx(existing.value!.id, b.id)
    existing.value = await db.transactions.get(existing.value!.id)
    ui.notify(r === 'created' ? `已分享到「${b.name}」` : `已更新「${b.name}」裡的那筆`)
  } catch (e) {
    ui.notify((e as Error).message)
  }
}

const topCats = computed(() =>
  categories.value.filter((c) => c.kind === (kind.value === 'income' ? 'income' : 'expense') && !c.parentId && !c.hidden),
)
const recentCats = ref<string[]>([])
const recentShown = computed(() =>
  recentCats.value.filter((i) => categoryMap.value.get(i)?.kind === kind.value && !categoryMap.value.get(i)?.hidden).slice(0, 5),
)

function pickTop(id: string) {
  if (editing.value) return router.push(`/settings/categories?edit=${id}`)
  manualCategory.value = true
  autoMatched.value = false
  parentId.value = id
  categoryId.value = id
}

function pickSub(id: string) {
  manualCategory.value = true
  autoMatched.value = false
  categoryId.value = categoryId.value === id ? parentId.value : id
}

function pickRecent(id: string) {
  manualCategory.value = true
  autoMatched.value = false
  categoryId.value = id
  parentId.value = categoryMap.value.get(id)?.parentId ?? id
}

function applyNotifyText(raw: string, hint = '') {
  const parsed = parseNotifyText(raw, accounts.value, rules.value, categories.value, hint)
  kind.value = parsed.kind
  if (parsed.amount !== undefined) expr.value = String(parsed.amount)
  if (parsed.date) date.value = parsed.date
  if (parsed.accountId) {
    accountId.value = parsed.accountId
    const acc = accountMap.value.get(parsed.accountId)
    if (acc) inputCurrency.value = acc.currency
  }
  if (parsed.currency && parsed.kind !== 'transfer') inputCurrency.value = parsed.currency
  if (parsed.toAccountId) toAccountId.value = parsed.toAccountId
  if (parsed.note) note.value = parsed.note
  if (parsed.categoryId) {
    const c = categoryMap.value.get(parsed.categoryId)
    categoryId.value = parsed.categoryId
    parentId.value = c?.parentId ?? parsed.categoryId
    autoMatched.value = true
  }
  notifyBanner.value = '已從通知文字帶入，請確認金額與分類'
}

async function pasteFromClipboard() {
  try {
    const txt = await navigator.clipboard?.readText()
    if (txt?.trim()) {
      applyNotifyText(txt)
      return
    }
  } catch {
    // 權限被拒或瀏覽器不支援時改開手動貼上視窗
  }
  pasteText.value = ''
  showPaste.value = true
}

function submitPaste() {
  if (!pasteText.value.trim()) return ui.notify('請貼上通知文字')
  applyNotifyText(pasteText.value)
  showPaste.value = false
}

// 長按分類進入編輯模式（像 iPhone 主畫面）：圖示抖動、拖曳排序、點 − 隱藏、點圖示編輯
const editing = ref(false)
const editList = ref<Category[]>([])
watch([topCats, editing], () => (editList.value = [...topCats.value]), { immediate: true })
let pressTimer: ReturnType<typeof setTimeout> | undefined
let pressAt: { x: number; y: number } | null = null
function pressStart(e: PointerEvent) {
  if (editing.value) return
  pressAt = { x: e.clientX, y: e.clientY }
  clearTimeout(pressTimer)
  pressTimer = setTimeout(() => {
    editing.value = true
    navigator.vibrate?.(10)
    swallowNextClick()
  }, 450)
}
// 長按觸發後手指放開時的那次 click 會落在新出現的編輯圖示上，要吃掉
function swallowNextClick() {
  const eat = (e: Event) => {
    e.stopPropagation()
    e.preventDefault()
  }
  window.addEventListener('click', eat, { capture: true, once: true })
  window.addEventListener('pointerup', () => setTimeout(() => window.removeEventListener('click', eat, true), 400), { once: true })
}
function pressMove(e: PointerEvent) {
  if (pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > 8) pressEnd()
}
function pressEnd() {
  pressAt = null
  clearTimeout(pressTimer)
}
onUnmounted(() => clearTimeout(pressTimer))
const saveCatOrder = () => {
  const k = kind.value === 'income' ? 'income' : 'expense'
  const hiddenTops = categories.value.filter((c) => c.kind === k && !c.parentId && c.hidden)
  return reorder('categories', [...editList.value, ...hiddenTops])
}
async function hideCat(c: Category) {
  await saveCategory({ ...plain(c), hidden: true })
  if (parentId.value === c.id) parentId.value = categoryId.value = ''
  ui.notify(`已隱藏「${c.name}」，可到分類管理恢復`)
}

async function loadRate() {
  if (!isForeign.value && !crossTransfer.value) {
    rate.value = null
    return
  }
  rateLoading.value = true
  const [b, q] = crossTransfer.value ? [accCur.value, toAccount.value!.currency] : [inputCurrency.value, accCur.value]
  rate.value = await getRate(b, q, date.value)
  rateLoading.value = false
}
watch([inputCurrency, accountId, toAccountId, date, kind], loadRate)

// 跨幣別轉帳：自動帶入估算的轉入金額
watch([expr, rate, crossTransfer], () => {
  if (crossTransfer.value && rate.value && !existing.value) {
    const v = convert(toMinor(value.value, accCur.value), accCur.value, toAccount.value!.currency, rate.value.rate)
    toExpr.value = String(toMajor(v, toAccount.value!.currency))
  }
})

const activeParent = computed(() => parentId.value || topCats.value[0]?.id)
const activeSubCats = computed(() => (activeParent.value ? categories.value.filter((c) => c.parentId === activeParent.value && !c.hidden) : []))

let hydrating = true
watch(kind, (k, old) => {
  if (!hydrating && old && k !== old) {
    parentId.value = undefined
    categoryId.value = undefined
    manualCategory.value = false
    autoMatched.value = false
  }
})

// 麻布風格：輸入備註／商家時自動依關鍵字套用分類
watch(note, (val) => {
  if (hydrating || existing.value || manualCategory.value || kind.value === 'transfer') return
  const matched = matchRuleCategory(val, rules.value, categories.value, kind.value)
  if (matched) {
    const c = categoryMap.value.get(matched)
    categoryId.value = matched
    parentId.value = c?.parentId ?? matched
    autoMatched.value = true
  }
})

onMounted(async () => {
  rules.value = await getRules(ui.bookId)
  const bookTxs = await db.transactions.where('bookId').equals(ui.bookId).reverse().sortBy('createdAt')
  const counts = new Map<string, number>()
  for (const t of bookTxs.slice(0, 80)) if (t.categoryId) counts.set(t.categoryId, (counts.get(t.categoryId) ?? 0) + 1)
  recentCats.value = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)

  const copyFrom = route.query.copy ? await db.transactions.get(String(route.query.copy)) : undefined
  const src = props.id ? await db.transactions.get(props.id) : copyFrom
  if (props.id && !src) return router.replace('/')
  if (src) {
    if (props.id) existing.value = src
    kind.value = src.kind === 'adjust' ? 'income' : src.kind
    accountId.value = src.accountId
    toAccountId.value = src.toAccountId ?? ''
    inList.value = !src.hideInList
    if (props.id) splitSet.value = { amount: src.amount, split: src.split }
    const acc = await db.accounts.get(src.accountId)
    if (src.original) {
      inputCurrency.value = src.original.currency
      expr.value = String(toMajor(src.original.amount, src.original.currency))
      overrideExpr.value = String(toMajor(src.amount, acc?.currency ?? 'TWD'))
    } else {
      inputCurrency.value = acc?.currency ?? 'TWD'
      expr.value = String(toMajor(src.amount, inputCurrency.value))
    }
    if (src.toAccountId && src.toAmount !== undefined) {
      const to = await db.accounts.get(src.toAccountId)
      toExpr.value = String(toMajor(src.toAmount, to?.currency ?? 'TWD'))
    }
    const c = src.categoryId ? await db.categories.get(src.categoryId) : undefined
    categoryId.value = c?.id
    parentId.value = c?.parentId ?? c?.id
    note.value = src.note
    date.value = props.id ? src.date : today()
    actualExpr.value = String(toMajor(src.amount, acc?.currency ?? 'TWD'))
  } else {
    if (route.query.kind === 'income' || route.query.kind === 'transfer') kind.value = route.query.kind
    const last = bookTxs[0]
    const acc = (last && accountMap.value.get(last.accountId)) || (await db.accounts.where('bookId').equals(ui.bookId).first())
    accountId.value = (accountMap.value.get(String(route.query.account ?? '')) ?? acc)?.id ?? ''
    inputCurrency.value = (await db.accounts.get(accountId.value))?.currency ?? 'TWD'

    // iOS 捷徑 / URL 參數快速帶入
    if (route.query.text) {
      applyNotifyText(String(route.query.text), String(route.query.account ?? ''))
    } else {
      if (route.query.amount) expr.value = String(route.query.amount)
      if (route.query.date) date.value = String(route.query.date)
      if (route.query.note) note.value = String(route.query.note)
      if (route.query.account) {
        const qAcc = String(route.query.account)
        const hit = accountMap.value.get(qAcc) ?? matchAccountByText(qAcc, accounts.value)
        if (hit) {
          accountId.value = hit.id
          inputCurrency.value = hit.currency
        }
      }
      if (route.query.category) {
        const qCat = String(route.query.category).toLowerCase()
        const hit =
          categoryMap.value.get(String(route.query.category)) ??
          categories.value.find((c) => !c.hidden && c.name.toLowerCase() === qCat)
        if (hit) {
          categoryId.value = hit.id
          parentId.value = hit.parentId ?? hit.id
        }
      } else if (note.value && kind.value !== 'transfer') {
        const matched = matchRuleCategory(note.value, rules.value, categories.value, kind.value)
        if (matched) {
          const c = categoryMap.value.get(matched)
          categoryId.value = matched
          parentId.value = c?.parentId ?? matched
          autoMatched.value = true
        }
      }
    }
  }
  loadRate()
  await nextTick()
  hydrating = false
})

const canSave = computed(
  () =>
    value.value > 0 &&
    !!accountId.value &&
    (kind.value !== 'transfer' || (!!toAccountId.value && toAccountId.value !== accountId.value)),
)

const toMinorOf = (e: string, code: string) => toMinor(Math.max(0, evaluate(e)), code)

async function save(again = false) {
  if (!canSave.value) {
    ui.notify(value.value <= 0 ? '請輸入金額' : kind.value === 'transfer' ? '請選擇不同的轉入帳戶' : '請選擇帳戶')
    return
  }
  const base: Partial<Transaction> = existing.value ? plain(existing.value) : {}
  const tx: Parameters<typeof saveTx>[0] = {
    ...base,
    bookId: existing.value?.bookId ?? ui.bookId,
    kind: kind.value,
    date: date.value,
    accountId: accountId.value,
    note: note.value.trim(),
    hideInList: kind.value === 'transfer' && !inList.value ? true : undefined,
    amount: minor.value,
    categoryId: kind.value === 'transfer' ? undefined : categoryId.value,
    toAccountId: kind.value === 'transfer' ? toAccountId.value : undefined,
    toAmount: undefined,
    original: undefined,
  }
  // 沒填的話會變成一邊扣款、另一邊入帳 0 元
  if (crossTransfer.value && !toMinorOf(toExpr.value, toAccount.value!.currency)) return ui.notify('請輸入轉入金額')
  if (isForeign.value) {
    const override = overrideExpr.value ? toMinor(Math.max(0, evaluate(overrideExpr.value)), accCur.value) : null
    const amount = override ?? converted.value
    if (!amount) {
      ui.notify(override === 0 ? '實際入帳金額要大於 0' : '取不到匯率，請填入實際入帳金額')
      return
    }
    tx.amount = amount
    tx.original = {
      currency: inputCurrency.value,
      amount: minor.value,
      rate: override ? toMajor(override, accCur.value) / value.value : rate.value!.rate,
      rateDate: rate.value?.date ?? date.value,
      rateSource: override ? '手動輸入' : rate.value!.source,
      feeRate: override ? 0 : feeRate.value,
    }
  }
  tx.split = split.value && plain(split.value)
  if (crossTransfer.value) tx.toAmount = toMinorOf(toExpr.value, toAccount.value!.currency)
  if (existing.value && (await saveEdit(tx as Transaction, plain(existing.value))) === 'conflict') {
    ui.notify('有人剛改過這筆，請選一個版本')
    return router.replace('/share')
  }
  if (!existing.value) await saveTx(tx)
  if (route.query.todo) await removeTodo(ui.bookId, String(route.query.todo))
  ui.notify(existing.value ? '已更新' : '已記一筆')
  if (again) {
    expr.value = ''
    note.value = ''
    overrideExpr.value = ''
    splitSet.value = null
  } else router.back()
}

async function remove() {
  if (!existing.value) return
  if (await changedSince(plain(existing.value))) ui.notify('有人剛改過這筆，請重新打開確認')
  else {
    await deleteTx(existing.value.id)
    ui.notify('已刪除')
  }
  router.back()
}

// 以已存的交易為準，不受表單上還沒儲存的帳戶變更影響
const pendingToCurrency = computed(() => {
  const tx = existing.value
  const to = tx?.toAccountId ? accountMap.value.get(tx.toAccountId) : undefined
  return to && to.currency !== accountMap.value.get(tx!.accountId)?.currency ? to.currency : null
})

async function confirmPending() {
  const tx = existing.value!
  const acc = accountMap.value.get(tx.accountId)!
  const actual = toMinorOf(actualExpr.value, acc.currency)
  const ok = await confirmTx(tx.id, actual, {
    toAmount: pendingToCurrency.value ? toMinorOf(toExpr.value, pendingToCurrency.value) : undefined,
    originalDecimals: tx.original ? cinfo(tx.original.currency).decimals : undefined,
    accountDecimals: cinfo(acc.currency).decimals,
    sameCurrency: !pendingToCurrency.value,
  })
  if (!ok) return ui.notify(actual ? '請輸入轉入金額' : '金額要大於 0')
  ui.notify('已確認')
  router.back()
}

const title = computed(() => (existing.value ? '編輯' : '記一筆'))
</script>

<template>
  <main class="page no-nav editor">
    <TopBar :title="title" back>
      <button v-if="!existing" type="button" class="text-btn" @click="pasteFromClipboard">貼上通知</button>
      <RouterLink v-if="existing" :to="`/add?copy=${existing.id}`" class="icon-btn" aria-label="複製">⧉</RouterLink>
    </TopBar>

    <div v-if="notifyBanner" class="banner" style="margin-bottom: 8px">
      <span>📲</span>
      <span class="grow small">{{ notifyBanner }}</span>
      <button type="button" class="plain small muted" @click="notifyBanner = ''">✕</button>
    </div>

    <div v-if="existing?.status === 'pending'" class="card pending-card">
      <div><span class="badge pending">待確認</span> {{ existing.pendingReason }}</div>
      <div v-if="existing.original" class="small muted" style="margin-top: 4px">
        原幣 {{ formatMoney(existing.original.amount, existing.original.currency) }} · 估算匯率 {{ existing.original.rate.toFixed(4) }}
        <template v-if="existing.original.feeRate"> · 含手續費 {{ (existing.original.feeRate * 100).toFixed(1) }}%</template>
      </div>
      <label v-if="pendingToCurrency" class="confirm-row">
        <span class="small">轉入金額（{{ pendingToCurrency }}）</span>
        <input v-model="toExpr" inputmode="decimal" class="actual" />
      </label>
      <div class="confirm-row">
        <label class="small">實際{{ existing.kind === 'transfer' ? '扣款' : '入帳' }}金額（{{ accountMap.get(existing.accountId)?.currency }}）</label>
        <input v-model="actualExpr" inputmode="decimal" class="actual" />
        <button class="btn" @click="confirmPending">確認</button>
      </div>
    </div>

    <div class="seg kinds">
      <button :class="{ on: kind === 'expense' }" @click="kind = 'expense'">支出</button>
      <button :class="{ on: kind === 'income' }" @click="kind = 'income'">收入</button>
      <button :class="{ on: kind === 'transfer' }" @click="kind = 'transfer'">轉帳</button>
    </div>

    <div class="amount card">
      <button v-if="kind !== 'transfer'" class="cur-btn" @click="showCurrency = true">{{ inputCurrency }} ▾</button>
      <span v-else class="cur-btn static">{{ accCur }}</span>
      <input v-model="note" class="note-in" placeholder="備註" maxlength="200" />
      <div ref="valueEl" class="value num" :class="[kind, valueSize]">{{ expr || '0' }}</div>
    </div>
    <RouterLink v-if="kind === 'transfer' && !existing" :to="`/swipe?from=${accountId}`" replace class="swipe-link small">改用滑滑轉帳 ›</RouterLink>
    <div v-if="isForeign" class="fx small">
      <template v-if="rateLoading">取得匯率中…</template>
      <template v-else-if="rate">
        ≈ <b class="num">{{ formatMoney(converted ?? 0, accCur) }}</b>
        <span class="muted">（1 {{ inputCurrency }} = {{ rate.rate.toFixed(4) }} {{ accCur }} · {{ rate.date }}{{ rate.stale ? ' 離線快取' : '' }}<template v-if="feeRate"> · 含海外手續費 {{ (feeRate * 100).toFixed(1) }}%</template>）</span>
      </template>
      <template v-else><span class="expense">取不到匯率，請填入實際入帳金額</span></template>
    </div>

    <template v-if="kind !== 'transfer'">
      <div v-if="(recentShown.length && !existing && !editing) || autoMatched" class="cat-top-bar">
        <div v-if="recentShown.length && !existing && !editing" class="recent-strip">
          <button
            v-for="id in recentShown"
            :key="id"
            type="button"
            class="chip recent-chip"
            :class="{ on: categoryId === id }"
            @click="pickRecent(id)"
          >
            <CatIcon :icon="categoryMap.get(id)?.icon" :color="categoryMap.get(id)?.color" :size="20" />
            <span>{{ categoryMap.get(id)?.name }}</span>
          </button>
        </div>
        <span v-if="autoMatched" class="badge auto-badge">⚡ 自動歸類</span>
      </div>

      <div v-if="editing" class="edit-bar">
        <span class="small muted">拖曳排序 · 點圖示編輯 · 點 − 隱藏</span>
        <button type="button" class="done" @click="editing = false">完成</button>
      </div>
      <VueDraggable v-if="editing" v-model="editList" class="cat-grid jiggle" :animation="200" :force-fallback="true" @end="saveCatOrder">
        <div v-for="(c, i) in editList" :key="c.id" class="cat" :style="{ animationDelay: `${(i % 3) * -0.09}s` }" @click="pickTop(c.id)">
          <span class="icon-wrap">
            <CatIcon :icon="c.icon" :color="c.color" :size="46" />
            <button type="button" class="minus" aria-label="隱藏" @click.stop="hideCat(c)" @pointerdown.stop>−</button>
          </span>
          <span>{{ c.name }}</span>
        </div>
        <template #footer>
          <RouterLink :to="`/settings/categories?new=${kind === 'income' ? 'income' : 'expense'}`" class="cat add-tile">
            <span class="add-icon">＋</span>
            <span>新增</span>
          </RouterLink>
        </template>
      </VueDraggable>

      <!-- MOZE 雙欄連動分類選擇器 -->
      <div v-else class="moze-cats card">
        <div class="moze-left">
          <button
            v-for="c in topCats"
            :key="c.id"
            type="button"
            class="moze-top"
            :class="{ on: activeParent === c.id, picked: categoryId === c.id }"
            @click="pickTop(c.id)"
            @pointerdown="pressStart"
            @pointermove="pressMove"
            @pointerup="pressEnd"
            @pointercancel="pressEnd"
            @pointerleave="pressEnd"
            @contextmenu.prevent
          >
            <CatIcon :icon="c.icon" :color="c.color" :size="28" />
            <span class="moze-name">{{ c.name }}</span>
          </button>
        </div>
        <div class="moze-right">
          <div class="moze-right-head">
            <span class="small muted">{{ categoryMap.get(activeParent ?? '')?.name ?? '分類' }}</span>
            <RouterLink to="/settings/categories" class="small manage-link">管理 ›</RouterLink>
          </div>
          <div v-if="activeSubCats.length" class="moze-subgrid">
            <button
              v-for="c in activeSubCats"
              :key="c.id"
              type="button"
              class="moze-sub"
              :class="{ on: categoryId === c.id }"
              @click="pickSub(c.id)"
            >
              <CatIcon :icon="c.icon" :color="c.color" :size="30" />
              <span>{{ c.name }}</span>
            </button>
          </div>
          <div v-else class="moze-empty small muted">
            無子分類，點左側即可選用此大類
          </div>
        </div>
      </div>
    </template>

    <div class="list">
      <div class="field">
        <label>{{ kind === 'transfer' ? '轉出帳戶' : '帳戶' }}</label>
        <select v-model="accountId">
          <option v-for="a in kind === 'transfer' ? transferAccounts : activeAccounts" :key="a.id" :value="a.id">{{ iconText(a.icon) }} {{ a.name }}（{{ a.currency }}）</option>
        </select>
      </div>
      <div v-if="kind === 'transfer'" class="field">
        <label>轉入帳戶</label>
        <select v-model="toAccountId">
          <option value="" disabled>選擇帳戶</option>
          <option v-for="a in transferAccounts.filter((a) => a.id !== accountId)" :key="a.id" :value="a.id">{{ iconText(a.icon) }} {{ a.name }}（{{ a.currency }}）</option>
        </select>
      </div>
      <label v-if="kind === 'transfer'" class="field">
        <span class="label">顯示在明細</span>
        <span class="grow" />
        <input v-model="inList" type="checkbox" @change="!existing && ui.setInList('transfer', inList)" />
      </label>
      <div v-if="crossTransfer" class="field">
        <label>轉入金額</label>
        <input v-model="toExpr" inputmode="decimal" />
        <span class="hint">{{ toAccount?.currency }}</span>
      </div>
      <div v-if="isForeign" class="field">
        <label>實際入帳</label>
        <input v-model="overrideExpr" inputmode="decimal" :placeholder="converted !== null ? `留空用估算 ${toMajor(converted, accCur)}` : '必填'" />
        <span class="hint">{{ accCur }}</span>
      </div>
      <button v-if="canSplit" type="button" class="field split-row" :disabled="!finalAmount" @click="showSplit = true">
        <span class="label">拆帳</span><span class="grow">{{ splitText }}</span><span class="muted">›</span>
      </button>
      <div class="field">
        <label>日期</label>
        <input v-model="date" type="date" required />
      </div>
      <button v-for="b in shareTargets" :key="b.id" type="button" class="field split-row" @click="shareOut(b)">
        <span class="label">分享</span><span class="grow">{{ existing?.sharedTo?.[b.id] ? `更新「${b.name}」裡的那筆` : `放到「${b.name}」` }}</span><span class="muted">›</span>
      </button>
    </div>

    <div class="actions">
      <button v-if="existing" class="btn danger" @click="remove">刪除</button>
      <button v-else class="btn ghost" @click="save(true)">再記一筆</button>
    </div>

    <div class="pad-wrap">
      <Keypad v-model="expr" :decimals="cinfo(kind === 'transfer' ? accCur : inputCurrency).decimals" @submit="save()" />
    </div>

    <Sheet v-if="showCurrency" title="幣別" @close="showCurrency = false">
      <div class="list">
        <button v-for="c in CURRENCIES" :key="c.code" class="row" @click="inputCurrency = c.code; showCurrency = false">
          <span class="grow">{{ c.code }} <span class="sub">{{ c.name }}</span></span>
          <span v-if="c.code === accCur" class="badge">帳戶幣別</span>
          <span v-if="c.code === inputCurrency">✓</span>
        </button>
      </div>
    </Sheet>

    <SplitSheet v-if="showSplit" :amount="finalAmount" :currency="accCur" :members="splitPeople" :me="me" :split="split" @close="showSplit = false" @save="setSplit" />

    <Sheet v-if="showPaste" title="貼上銀行／LINE 通知" @close="showPaste = false">
      <p class="help" style="margin: 0 4px 10px">貼上刷卡、轉帳或 LINE Pay 通知文字，自動解析金額、帳戶與商家。</p>
      <textarea v-model="pasteText" class="paste-box" rows="4" placeholder="例如：國泰世華卡號末四碼1234於星巴克消費NT$165" />
      <button class="btn block" style="margin-top: 10px" @click="submitPaste">解析並帶入</button>
    </Sheet>
  </main>
</template>

<style scoped>
.editor { padding-bottom: calc(260px + var(--safe-b)); }
.kinds { margin-bottom: 10px; }
.amount { display: flex; align-items: center; gap: 10px; padding: 10px 14px; margin-bottom: 6px; }
.cur-btn { border: 0; background: var(--surface-2); border-radius: 10px; padding: 6px 10px; font-weight: 600; font-size: 0.8125rem; }
.cur-btn.static { color: var(--muted); }
.note-in { flex: 1 1 0; min-width: 0; border: 0; background: transparent; padding: 6px 2px; font-size: 0.9375rem; }
.note-in:focus { outline: none; }
.value { flex: 0 1 auto; max-width: 62%; text-align: right; font-size: 1.625rem; font-weight: 700; overflow-x: auto; white-space: nowrap; scrollbar-width: none; }
.value::-webkit-scrollbar { display: none; }
.value.sm { font-size: 1.3125rem; }
.value.xs { font-size: 1.0625rem; }
.value.transfer { color: var(--text); }
.fx { margin: 0 6px 10px; }
.swipe-link { display: block; text-align: right; margin: -4px 6px 10px; color: var(--accent); text-decoration: none; }
.recent-label { margin: 2px 4px 6px; }
.cat { -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; }
.edit-bar { display: flex; align-items: center; justify-content: space-between; margin: 0 4px 8px; }
.edit-bar .done { border: 0; background: var(--accent); color: #fff; font: inherit; font-weight: 600; border-radius: 99px; padding: 5px 14px; }
.jiggle .cat { position: relative; cursor: grab; animation: jiggle 0.26s ease-in-out infinite alternate; }
.jiggle .sortable-chosen, .jiggle .sortable-ghost { animation: none; }
.jiggle .sortable-ghost { opacity: 0.35; }
.icon-wrap { position: relative; display: inline-block; }
.minus { position: absolute; top: -7px; left: -7px; width: 22px; height: 22px; border-radius: 50%; border: 0; padding: 0; background: color-mix(in srgb, var(--text) 70%, transparent); color: var(--bg); font-size: 1rem; line-height: 22px; font-weight: 700; }
.add-tile { text-decoration: none; color: var(--muted); }
.add-icon { width: 46px; height: 46px; border-radius: 14px; border: 1.5px dashed var(--border); display: grid; place-items: center; font-size: 1.25rem; }
@keyframes jiggle { from { transform: rotate(-2.2deg); } to { transform: rotate(2.2deg); } }
@media (prefers-reduced-motion: reduce) { .jiggle .cat { animation: none; } }
.cat-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px 4px; margin-bottom: 10px; }
.cat { border: 0; background: transparent; display: flex; flex-direction: column; align-items: center; gap: 3px; font-size: 0.75rem; padding: 2px 0; }
.cat .cat-icon { transition: transform 0.1s; }
.cat.on .cat-icon { transform: scale(1.06); box-shadow: 0 0 0 2px currentColor; }
.chip { white-space: nowrap; }
.chip .cat-icon { vertical-align: -0.3em; border-radius: 6px; }
.cat.on { font-weight: 600; }
.subs { margin-bottom: 12px; }
.text-btn { margin-left: auto; border: 0; background: transparent; color: var(--accent); font: inherit; font-weight: 600; padding: 6px 8px; }
.plain { border: 0; background: transparent; padding: 0; color: inherit; font: inherit; }
.cat-top-bar { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.recent-strip { flex: 1; min-width: 0; display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; padding: 2px 0; }
.recent-strip::-webkit-scrollbar { display: none; }
.recent-chip { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px 4px 6px; font-size: 0.8125rem; flex: none; }
.recent-chip.on { background: var(--accent); color: #fff; }
.auto-badge { flex: none; background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent); font-weight: 600; }
.moze-cats { display: grid; grid-template-columns: 40% 60%; padding: 0; overflow: hidden; height: 214px; margin-bottom: 10px; }
.moze-left { overflow-y: auto; border-right: 1px solid var(--border); background: var(--surface-2); padding: 4px; display: flex; flex-direction: column; gap: 2px; }
.moze-top { border: 0; background: transparent; color: inherit; font: inherit; display: flex; align-items: center; gap: 8px; padding: 7px 8px; border-radius: 10px; text-align: left; width: 100%; -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; }
.moze-top.on { background: var(--surface); font-weight: 600; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06); }
.moze-top.picked { color: var(--accent); }
.moze-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.875rem; }
.moze-right { overflow-y: auto; padding: 8px 10px; display: flex; flex-direction: column; }
.moze-right-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.manage-link { color: var(--accent); text-decoration: none; font-weight: 600; }
.moze-subgrid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px 4px; }
.moze-sub { border: 0; background: transparent; color: inherit; font: inherit; display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 2px; border-radius: 10px; font-size: 0.75rem; }
.moze-sub.on { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); font-weight: 600; }
.moze-sub.on .cat-icon { box-shadow: 0 0 0 2px var(--accent); }
.moze-empty { flex: 1; display: grid; place-items: center; text-align: center; padding: 12px; }
.paste-box { width: 100%; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); color: inherit; font: inherit; font-size: 1rem; padding: 10px 12px; resize: vertical; }
.split-row { width: 100%; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; }
.split-row + .field, .field + .split-row { border-top: 1px solid var(--border); }
.actions { display: flex; justify-content: flex-end; margin-bottom: 8px; }
.pad-wrap {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  padding: 8px 12px calc(10px + var(--safe-b));
  background: color-mix(in srgb, var(--bg) 94%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-top: 1px solid var(--border);
  z-index: 10;
}
.pad-wrap > * { max-width: 536px; margin: 0 auto; }
.pending-card { border: 1px solid color-mix(in srgb, var(--pending) 40%, transparent); }
.confirm-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
.actual { flex: 1; min-width: 100px; border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; background: var(--bg); }
</style>
