import type { Account, Recurring } from '../db/types'
import { clampDay, fmt, parse, type DateStr } from './dates'
import { toMajor, toMinor } from './money'
import { isFinished, nextDate, occurrenceDate } from './recurrence'

const PER_YEAR = { daily: 365, weekly: 365 / 7, monthly: 12, yearly: 1 }

/** 平均一年發生幾次 */
export function timesPerYear(rule: Pick<Recurring, 'freq' | 'interval'>): number {
  return PER_YEAR[rule.freq] / Math.max(1, rule.interval)
}

export interface RecurringSums {
  expense: number
  income: number
  net: number
}

export interface RecurringSummary {
  /** 平均每月、每年的固定收支（帳本幣別最小單位） */
  month: RecurringSums
  year: RecurringSums
  /** 本月還沒入帳的部分 */
  upcoming: RecurringSums & { count: number }
  /** 納入統計的規則數；轉帳、已暫停、已結束、缺匯率的不算 */
  count: number
  /** 抓不到匯率而沒有計入的幣別 */
  missing: string[]
}

/** 單次金額換算為帳本幣別（主要單位，未四捨五入）；抓不到匯率回傳 null */
function perTime(rule: Recurring, account: Account | undefined, bookCurrency: string, rates: Map<string, number>): number | null {
  const rate = rule.currency === bookCurrency ? 1 : rates.get(rule.currency)
  if (!rate) return null
  // 與補跑引擎一致：外幣支出才加海外手續費
  const foreign = rule.template.kind === 'expense' && !!account && account.currency !== rule.currency
  return toMajor(rule.amount, rule.currency) * rate * (1 + (foreign ? account.credit?.foreignFeeRate ?? 0 : 0))
}

/**
 * 週期記帳的固定收支統計。每週、每年等不同頻率先攤成年額再除以 12，
 * 最後才四捨五入，避免小額訂閱的誤差累加。
 */
export function summarizeRecurring(
  rules: Recurring[],
  accounts: Map<string, Account>,
  bookCurrency: string,
  rates: Map<string, number>,
  today: DateStr,
): RecurringSummary {
  const year = { expense: 0, income: 0 }
  const up = { expense: 0, income: 0 }
  const missing = new Set<string>()
  let count = 0
  let upCount = 0
  const { y, m } = parse(today)
  const monthStart = fmt(y, m, 1)
  const monthEnd = clampDay(y, m, 31)

  for (const r of rules) {
    const kind = r.template.kind
    if (kind === 'transfer' || !r.active || !nextDate(r)) continue
    const each = perTime(r, accounts.get(r.template.accountId), bookCurrency, rates)
    if (each === null) {
      missing.add(r.currency)
      continue
    }
    count++
    year[kind] += each * timesPerYear(r)
    for (let k = r.generated; !isFinished(r, k) && occurrenceDate(r, k) <= monthEnd; k++) {
      if (occurrenceDate(r, k) < monthStart) continue // 之前漏跑、等補記的期數不算本月
      up[kind] += each
      upCount++
    }
  }

  const sums = (s: { expense: number; income: number }, div = 1): RecurringSums => {
    const expense = toMinor(s.expense / div, bookCurrency)
    const income = toMinor(s.income / div, bookCurrency)
    return { expense, income, net: income - expense }
  }
  return { month: sums(year, 12), year: sums(year), upcoming: { ...sums(up), count: upCount }, count, missing: [...missing] }
}
