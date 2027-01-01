import { db } from '../db/schema'
import { makeTx } from '../db/factory'
import { confirmTx } from '../db/repo'
import type { Transaction } from '../db/types'
import { addDays, today } from '../domain/dates'
import { getRate } from '../domain/fx'
import { convert, formatMoney, toMinor } from '../domain/money'
import { runScheduler } from '../domain/scheduler'
import { parseNotifyText } from './notifyParser'
import { getRules } from './rules'

export interface ImportResult {
  status: 'saved' | 'skipped' | 'incomplete'
  message: string
  text: string
}

const TRANSACTION = /消費|刷卡|扣款|付款|扣繳|代繳|繳款|繳費|入帳|存入|轉帳|轉入|轉出|匯入|匯出|退款|退刷|刷退|提款|提領|支付|交易|薪資|收款/
const NOT_DONE = /驗證碼|動態密碼|OTP|失敗|未成功|未完成|被拒|預計|即將|將於|應繳|截止|滿\s*(?:NT)?\$?\s*[\d,]+\s*元?.{0,6}(?:送|享|回饋|折)|抽獎|登錄活動/i
const DUP_MS = 2 * 60_000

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

/** 把一則通知直接記成已確認的交易 */
export async function importNotification(raw: string, bookId: string, hint = ''): Promise<ImportResult> {
  const text = raw.trim()
  const done = (status: ImportResult['status'], message: string): ImportResult => ({ status, message, text })
  const flat = text.normalize('NFKC')
  if (!TRANSACTION.test(flat) || NOT_DONE.test(flat)) return done('skipped', '這則通知不是已完成的交易，沒有記帳')

  const accounts = await db.accounts.where('bookId').equals(bookId).sortBy('sortOrder')
  const categories = await db.categories.where('bookId').equals(bookId).toArray()
  const p = parseNotifyText(text, accounts, await getRules(bookId), categories, hint)
  const acc = accounts.find((a) => a.id === p.accountId)
  const to = accounts.find((a) => a.id === p.toAccountId)
  if (!p.amount) return done('incomplete', '讀不出金額，請補上')
  if (!acc) return done('incomplete', '認不出是哪個帳戶，請補上')
  if (p.cardPayment && !to) return done('incomplete', '認不出繳的是哪張信用卡，請補上')

  const date = p.date ?? today()
  const cur = p.currency ?? acc.currency
  const minor = toMinor(p.amount, cur)
  let amount = minor
  let original: Transaction['original']
  if (cur !== acc.currency) {
    const r = await getRate(cur, acc.currency, date)
    if (!r) return done('incomplete', '無法取得匯率，請補上金額')
    const feeRate = p.kind === 'expense' ? acc.credit?.foreignFeeRate ?? 0 : 0
    amount = convert(minor, cur, acc.currency, r.rate, feeRate)
    original = { currency: cur, amount: minor, rate: r.rate, rateDate: r.date, rateSource: r.source, feeRate }
  }

  // 轉給別人的帳戶：錢已離開，記成支出
  const kind = p.kind === 'transfer' && !to ? 'expense' : p.kind
  let toAmount: number | undefined
  if (kind === 'transfer' && to && to.currency !== acc.currency) {
    const r = await getRate(acc.currency, to.currency, date)
    if (!r) return done('incomplete', '無法取得匯率，請補上轉入金額')
    toAmount = convert(amount, acc.currency, to.currency, r.rate)
  }

  // 已開自動扣款的卡片由 App 自己產生繳款，通知只用來更新成實際金額
  if (p.cardPayment && to?.credit && to.credit.autopay !== 'off') {
    await runScheduler()
    const near = (await db.transactions.where('toAccountId').equals(to.id).toArray()).find(
      (t) =>
        t.autopayOf && t.date >= addDays(date, -7) && t.date <= addDays(date, 7) &&
        (t.status === 'pending' || t.amount === amount || /自動|扣繳|扣款/.test(flat)),
    )
    if (near) {
      await confirmTx(near.id, amount, { sameCurrency: to.currency === acc.currency, toAmount })
      return done('saved', `已更新 ${to.name} 繳款 ${formatMoney(amount, acc.currency)}`)
    }
  }

  const key = `n:${bookId}:${hash(hint + '\n' + text)}`
  const now = Date.now()
  const tx = makeTx({
    bookId, kind, date, time: p.time, amount, original,
    accountId: acc.id,
    toAccountId: kind === 'transfer' ? to?.id : undefined,
    toAmount,
    categoryId: kind === 'transfer' ? undefined : p.categoryId,
    note: p.note ?? (p.cardPayment ? `${to!.name} 繳款` : flat.replace(/\s+/g, ' ').slice(0, 40)),
    // 有交易時間的通知內容不會重複；沒有時間的可能是同店同額的另一筆，只擋短時間內的重送
    autoKey: p.time ? key : `${key}:${now}`,
  })
  const near = (t: Transaction) => t.autoKey?.startsWith('n:') && t.date >= addDays(date, -1) && t.date <= addDays(date, 1)

  return db.transaction('rw', db.transactions, async () => {
    const same = await db.transactions.where('autoKey').startsWith(key).toArray()
    if (same.some((t) => p.time || now - t.createdAt < DUP_MS)) return done('skipped', '這則通知已經記過了')

    // 自己帳戶互轉時兩家銀行都會通知，合併成一筆轉帳
    if (kind === 'income') {
      const pair = await db.transactions.where('toAccountId').equals(acc.id).filter((t) => t.kind === 'transfer' && (t.toAmount ?? t.amount) === amount && !!near(t)).first()
      if (pair) return done('skipped', '這筆入帳已包含在轉帳裡')
    } else if (kind === 'transfer' && to) {
      const pair = await db.transactions.where('accountId').equals(to.id).filter((t) => t.kind === 'income' && t.amount === (toAmount ?? amount) && !!near(t)).first()
      if (pair) await db.transactions.delete(pair.id)
    }
    await db.transactions.add(tx)
    const where = kind === 'transfer' ? `${acc.name} → ${to!.name}` : `${acc.name} ${kind === 'income' ? '收入' : '支出'}`
    return done('saved', `已記帳：${where} ${formatMoney(amount, acc.currency)}`)
  })
}
