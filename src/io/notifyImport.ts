import { db, getMeta, setMeta, uid } from '../db/schema'
import { makeTx, plain } from '../db/factory'
import { confirmTx } from '../db/repo'
import type { Account, Transaction } from '../db/types'
import { addDays, today } from '../domain/dates'
import { getRate } from '../domain/fx'
import { convert, formatMoney, toMinor } from '../domain/money'
import { runScheduler } from '../domain/scheduler'
import { cleanNotifyText, parseNotifyText, type ParsedNotify } from './notifyParser'
import { getRules } from './rules'

export interface ImportResult {
  status: 'saved' | 'skipped' | 'incomplete'
  message: string
  text: string
}

const TRANSACTION = /消費|刷卡|扣款|付款|扣繳|代繳|繳款|繳費|入帳|存入|存現|儲值|加值|轉帳|轉入|轉出|匯入|匯出|退款|退刷|刷退|提款|提領|支付|交易|薪資|利息|股利|收款|交割/
const NOT_DONE = /驗證碼|動態密碼|OTP|失敗|未成功|未完成|被拒|預計|即將|將於|應繳|截止|預授權|(?:提款)?序號|處理中|待付款|待請款|滿\s*(?:NT)?\$?\s*[\d,]+\s*元?.{0,6}(?:送|享|回饋|折)|抽獎|登錄活動/i
const MINUTE = 60_000
const DUP_MS = 2 * MINUTE
/** 同一筆交易由不同來源各通知一次的時間差 */
const SAME_EVENT_MS = 5 * MINUTE
const TRANSFER_PAIR_MS = 15 * MINUTE

function hash(s: string): string {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36)
}

/** 捷徑可以一次送多則，每則之間用一行 === 分隔 */
export const splitNotifications = (raw: string) =>
  raw.split(/^\s*={3,}\s*$/m).map((s) => s.trim()).filter(Boolean)

// ---- 支付工具綁定的扣款帳戶（LINE Pay → 信用卡），依帳本存放
const linkKey = (bookId: string) => `payLinks:${bookId}`
export const getPayLinks = (bookId: string) => getMeta<Record<string, string>>(linkKey(bookId), {})
export const setPayLinks = (bookId: string, links: Record<string, string>) => setMeta(linkKey(bookId), plain(links))

// ---- 資料不足、等使用者補的通知；存進資料庫，關掉 App 也不會遺失
export interface AutoTodo {
  id: string
  text: string
  hint: string
  message: string
}
const todoKey = (bookId: string) => `autoTodo:${bookId}`
export const getTodos = (bookId: string) => getMeta<AutoTodo[]>(todoKey(bookId), [])
export async function addTodo(bookId: string, r: ImportResult, hint: string): Promise<AutoTodo> {
  return db.transaction('rw', db.meta, async () => {
    const list = await getTodos(bookId)
    const same = list.find((t) => t.text === r.text && t.hint === hint)
    if (same) return same
    const todo = { id: uid(), text: r.text, hint, message: r.message }
    await setMeta(todoKey(bookId), [...list, todo])
    return todo
  })
}
export const removeTodo = (bookId: string, id: string) =>
  db.transaction('rw', db.meta, async () => {
    await setMeta(todoKey(bookId), (await getTodos(bookId)).filter((t) => t.id !== id))
  })

// ---- 最近收到的通知和處理結果；沒記到帳時看得出卡在哪一步。只留在這支手機
export interface AutoLog {
  at: number
  text: string
  status: ImportResult['status']
  message: string
}
export const LOG_KEY = 'autoLog'
const LOG_MAX = 20
export const getLog = () => getMeta<AutoLog[]>(LOG_KEY, [])
export const addLog = (entry: AutoLog) =>
  db.transaction('rw', db.meta, async () => setMeta(LOG_KEY, [entry, ...(await getLog())].slice(0, LOG_MAX)))

interface Plan {
  p: ParsedNotify
  acc: Account
  to?: Account
  amount: number
  tx: Parameters<typeof makeTx>[0]
}

/** 判讀通知但不寫入；回傳 ImportResult 代表不用記或資料不足 */
async function plan(text: string, bookId: string, hint: string, now = Date.now()): Promise<Plan | ImportResult> {
  const stop = (status: ImportResult['status'], message: string): ImportResult => ({ status, message, text })
  const flat = cleanNotifyText(text)
  if (!TRANSACTION.test(flat) || NOT_DONE.test(flat)) return stop('skipped', '這則通知不是已完成的交易，沒有記帳')

  const accounts = await db.accounts.where('bookId').equals(bookId).sortBy('sortOrder')
  const categories = await db.categories.where('bookId').equals(bookId).toArray()
  const p = parseNotifyText(text, accounts, await getRules(bookId), categories, hint)
  if (!p.amount) return stop('incomplete', '讀不出金額，請補上')
  if (p.ambiguous) return stop('incomplete', '這家銀行有多張信用卡，請在帳戶填上末四碼')
  if (p.settlement && !(p.accountId && p.toAccountId)) return stop('incomplete', '股票交割需要銀行和證券帳戶，請先新增證券帳戶')

  let acc = accounts.find((a) => a.id === p.accountId)
  let to = accounts.find((a) => a.id === p.toAccountId)
  const links = await getPayLinks(bookId)
  const linked = (id?: string) => accounts.find((a) => a.id === links[id ?? ''] && !a.archived)
  let note = p.note
  if (p.walletOut && !to) {
    to = linked(acc?.id)
    if (to?.type !== 'bank') return stop('incomplete', '認不出提領到哪個銀行帳戶，請補上')
  }
  // 支付工具綁卡或綁銀行時，錢是從綁定的帳戶出去
  if (acc?.type === 'ewallet' && p.viaPay && p.kind !== 'transfer' && !p.walletBalance && !/收款|好友|轉帳/.test(flat)) {
    const real = linked(acc.id)
    if (real) {
      note = [acc.name, note].filter(Boolean).join(' ')
      acc = real
    }
  }
  if (!acc && to?.type === 'ewallet') acc = linked(to.id) // 支付工具的儲值通知不會寫來源
  if (!acc) return stop('incomplete', '認不出是哪個帳戶，請補上')
  if (p.cardPayment && !to) return stop('incomplete', '認不出繳的是哪張信用卡，請補上')

  const date = p.date ?? today(new Date(now))
  const cur = p.currency ?? acc.currency
  const minor = toMinor(p.amount, cur)
  let amount = minor
  let original: Transaction['original']
  if (cur !== acc.currency) {
    const r = await getRate(cur, acc.currency, date)
    if (!r) return stop('incomplete', '無法取得匯率，請補上金額')
    const feeRate = p.kind === 'expense' ? acc.credit?.foreignFeeRate ?? 0 : 0
    amount = convert(minor, cur, acc.currency, r.rate, feeRate)
    original = { currency: cur, amount: minor, rate: r.rate, rateDate: r.date, rateSource: r.source, feeRate }
  }

  // 轉給別人的帳戶：錢已離開，記成支出
  const kind = p.kind === 'transfer' && !to ? 'expense' : p.kind
  let toAmount: number | undefined
  if (kind === 'transfer' && to && to.currency !== acc.currency) {
    const r = await getRate(acc.currency, to.currency, date)
    if (!r) return stop('incomplete', '無法取得匯率，請補上轉入金額')
    toAmount = convert(amount, acc.currency, to.currency, r.rate)
  }
  return {
    p, acc, to, amount,
    tx: {
      bookId, kind, date, time: p.time, amount, original,
      accountId: acc.id,
      toAccountId: kind === 'transfer' ? to?.id : undefined,
      toAmount,
      categoryId: kind === 'transfer' ? undefined : p.categoryId,
      note: note ?? (p.cardPayment ? `${to!.name} 繳款` : flat.replace(/\s+/g, ' ').slice(0, 40)),
    },
  }
}

const describe = ({ tx, acc, to, amount }: Plan) =>
  `${tx.kind === 'transfer' ? `${acc.name} → ${to!.name}` : `${acc.name} ${tx.kind === 'income' ? '收入' : '支出'}`} ${formatMoney(amount, acc.currency)}`

export interface Preview {
  status: 'ok' | 'skipped' | 'incomplete'
  message: string
  tx?: Plan['tx']
}

/** 設定精靈試讀用，不會寫入任何資料 */
export async function previewNotification(raw: string, bookId: string, hint = ''): Promise<Preview> {
  const r = await plan(raw.trim(), bookId, hint)
  return 'status' in r ? { status: r.status as Preview['status'], message: r.message } : { status: 'ok', message: describe(r), tx: r.tx }
}

/** 一次匯入一則或多則；資料不足的放進待補清單 */
export async function importAll(raw: string, bookId: string, hint = '', now?: number) {
  const results: ImportResult[] = []
  const added: AutoTodo[] = []
  for (const t of splitNotifications(raw)) {
    let r: ImportResult
    try {
      r = await importNotification(t, bookId, hint, now)
    } catch (e) {
      console.error('[auto]', e)
      r = { status: 'incomplete', message: '記帳失敗，請手動補上', text: t }
    }
    results.push(r)
    await addLog({ at: now ?? Date.now(), text: t, status: r.status, message: r.message })
    if (r.status === 'incomplete') added.push(await addTodo(bookId, r, hint))
  }
  return { results, added }
}

/** 把一則通知直接記成已確認的交易；now 是收到通知的時間，背景送來的會晚一點才處理 */
export async function importNotification(raw: string, bookId: string, hint = '', now = Date.now()): Promise<ImportResult> {
  const text = raw.trim()
  const done = (status: ImportResult['status'], message: string): ImportResult => ({ status, message, text })
  const r = await plan(text, bookId, hint, now)
  if ('status' in r) return r
  const { p, acc, to, amount } = r
  const { kind, date, toAmount } = r.tx

  // 已開自動扣款的卡片由 App 自己產生繳款，通知只用來更新成實際金額
  if (p.cardPayment && to?.credit && to.credit.autopay !== 'off') {
    await runScheduler()
    const near = (await db.transactions.where('toAccountId').equals(to.id).toArray()).filter(
      (t) =>
        t.autopayOf && t.accountId === acc.id && t.date >= addDays(date, -7) && t.date <= addDays(date, 7) &&
        (t.status === 'pending' || t.amount === amount || /自動|扣繳|扣款/.test(text)),
    )
    if (near.length === 1) {
      await confirmTx(near[0].id, amount, { sameCurrency: to.currency === acc.currency, toAmount })
      return done('saved', `已更新 ${to.name} 繳款 ${formatMoney(amount, acc.currency)}`)
    }
  }

  // 來源：p 支付工具、w 支付工具的餘額付款（銀行不會再通知）、t 沒寫對象的轉帳、b 其他
  const source = p.viaPay ? (p.walletBalance ? 'w' : 'p') : p.unnamedTransfer && kind === 'expense' ? 't' : 'b'
  // 有時間和店名就用交易內容當鍵：銀行 App 和 LINE 各發一則同樣的通知，只會記一筆
  const same = p.time && p.note
    ? [kind, acc.id, to?.id, p.currency, p.amount, date, p.time, p.note].join('|')
    : hint + '\n' + cleanNotifyText(text)
  const key = `n:${bookId}:${source}:${hash(same)}`
  const sourceOf = (t: Transaction) => t.autoKey?.split(':')[2]
  // 有交易時間的通知內容不會重複；沒有時間的可能是同店同額的另一筆，只擋短時間內的重送
  const tx = makeTx({ ...r.tx, autoKey: p.time ? key : `${key}:${now}` })
  tx.createdAt = now
  const at = (t: Transaction) => (t.time ? new Date(`${t.date}T${t.time}`).getTime() : t.createdAt)
  const within = (t: Transaction, ms: number) => !!t.autoKey?.startsWith('n:') && Math.abs(at(t) - at(tx)) <= ms

  return db.transaction('rw', db.transactions, db.accounts, async () => {
    const seen = await db.transactions.where('autoKey').startsWith(key).toArray()
    if (seen.some((t) => p.time || Math.abs(now - t.createdAt) < DUP_MS)) return done('skipped', '這則通知已經記過了')

    const nearby = await db.transactions.where('[bookId+date]').between([bookId, addDays(date, -3)], [bookId, addDays(date, 3)], true, true).toArray()

    if (p.reversal) {
      const origin = await db.transactions.where('accountId').equals(acc.id)
        .filter((t) => t.kind === 'expense' && t.amount === amount && !!t.autoKey?.startsWith('n:') && t.date >= addDays(date, -30)).first()
      if (!origin) return done('skipped', '取消的交易沒有記過，不用處理')
    }

    // 週期記帳（訂閱、房租）已經產生過這一筆
    if (nearby.some((t) => t.recurringId && t.kind === kind && t.accountId === acc.id && t.amount === amount)) return done('skipped', '週期記帳已經記過這一筆')

    // LINE Pay 和發卡銀行會各通知一次
    if (kind === 'expense') {
      const ewallets = new Set((await db.accounts.where('type').equals('ewallet').toArray()).map((a) => a.id))
      const twin = nearby.find(
        (t) =>
          t.kind === 'expense' && t.amount === amount && within(t, SAME_EVENT_MS) && [sourceOf(t), source].sort().join('') === 'bp' &&
          (t.accountId === acc.id || ewallets.has(t.accountId) || acc.type === 'ewallet'),
      )
      if (twin) {
        // 支付工具先到、只知道是錢包時，改成銀行通知說的實際帳戶
        if (ewallets.has(twin.accountId) && acc.type !== 'ewallet') await db.transactions.update(twin.id, { accountId: acc.id, updatedAt: now })
        return done('skipped', '和另一則付款通知是同一筆，已合併')
      }
    }

    // 自己帳戶互轉時兩家銀行都會通知，合併成一筆轉帳
    const notTransfer = /薪|獎金|利息|股利|股息|退款|退刷|刷退/
    if (kind === 'income' && !p.reversal && !notTransfer.test(text)) {
      const pair = nearby.find((t) => t.kind === 'transfer' && t.toAccountId === acc.id && (t.toAmount ?? t.amount) === amount && within(t, TRANSFER_PAIR_MS))
      if (pair) return done('skipped', '這筆入帳已包含在轉帳裡')
      const unnamed = nearby.find((t) => sourceOf(t) === 't' && t.kind === 'expense' && !t.autoKey!.endsWith(':fee') && t.accountId !== acc.id && t.amount === amount && within(t, TRANSFER_PAIR_MS))
      if (unnamed) {
        const { categoryId: _, ...rest } = unnamed
        await db.transactions.put({ ...rest, kind: 'transfer', toAccountId: acc.id, updatedAt: now })
        return done('saved', `已合併成轉帳 ${formatMoney(amount, acc.currency)}`)
      }
    } else if (kind === 'transfer' || source === 't') {
      const pair = nearby.find(
        (t) => t.kind === 'income' && !notTransfer.test(t.note) && t.accountId !== acc.id && (!to || t.accountId === to.id) && t.amount === (toAmount ?? amount) && within(t, TRANSFER_PAIR_MS),
      )
      if (pair) {
        await db.transactions.delete(pair.id)
        if (!to) Object.assign(tx, { kind: 'transfer', toAccountId: pair.accountId, categoryId: undefined })
      }
    }
    await db.transactions.add(tx)
    if (p.fee) await db.transactions.add(makeTx({ bookId, kind: 'expense', date, time: p.time, amount: toMinor(p.fee, acc.currency), accountId: acc.id, note: '手續費', autoKey: `${tx.autoKey}:fee` }))
    return done('saved', tx.kind === 'transfer' && !to ? `已記帳：轉帳 ${formatMoney(amount, acc.currency)}` : `已記帳：${describe(r)}`)
  })
}
