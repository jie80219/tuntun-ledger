import { describe, expect, it } from 'vitest'
import { summarizeRecurring } from '../src/domain/recurringStats'
import type { Recurring } from '../src/db/types'
import { account, credit } from './helpers'

const accounts = new Map(
  [account({ id: 'bank' }), account({ id: 'card', type: 'credit', credit: credit({ foreignFeeRate: 0.015 }) })].map((a) => [a.id, a]),
)
const today = '2026-12-10'

function rule(p: Partial<Recurring>, kind: Recurring['template']['kind'] = 'expense', accountId = 'bank'): Recurring {
  return {
    id: Math.random().toString(),
    bookId: 'b',
    name: 'x',
    template: { kind, accountId, note: '' },
    amount: 1200,
    currency: 'TWD',
    fxMode: 'auto',
    freq: 'monthly',
    interval: 1,
    startDate: '2026-12-20',
    generated: 0,
    active: true,
    updatedAt: 0,
    ...p,
  }
}
const run = (rules: Recurring[], rates = new Map<string, number>()) => summarizeRecurring(rules, accounts, 'TWD', rates, today)

describe('週期記帳統計', () => {
  it('不同頻率攤成每月與每年', () => {
    const s = run([
      rule({ amount: 15000 }),
      rule({ amount: 1200, freq: 'yearly', startDate: '2027-03-01' }),
      rule({ amount: 600, interval: 3, startDate: '2027-01-01' }),
      rule({ amount: 70, freq: 'weekly', startDate: '2027-01-01' }),
      rule({ amount: 50000 }, 'income'),
    ])
    expect(s.year).toEqual({ expense: 180000 + 1200 + 2400 + 3650, income: 600000, net: 600000 - 187250 })
    expect(s.month.expense).toBe(15604) // 187250 / 12 = 15604.17
    expect(s.month.net).toBe(50000 - 15604)
    expect(s.count).toBe(5)
  })

  it('小額先加總再四捨五入', () => {
    // 每筆每月 0.4 元，逐筆進位會變成 0
    const s = run(Array.from({ length: 5 }, () => rule({ amount: 5, freq: 'yearly' })))
    expect(s.month.expense).toBe(2)
  })

  it('轉帳、暫停、已結束不計入', () => {
    const s = run([
      rule({}, 'transfer'),
      rule({ active: false }),
      rule({ count: 3, generated: 3 }),
      rule({ endDate: '2026-12-01' }),
    ])
    expect(s.count).toBe(0)
    expect(s.year.expense).toBe(0)
    expect(s.upcoming.count).toBe(0)
  })

  it('本月還沒入帳：只算未產生且在月底前的期數', () => {
    const s = run([
      rule({ startDate: '2026-01-05', generated: 12 }), // 12/5 已入帳，下次 1/5
      rule({ startDate: '2026-01-31', generated: 11 }), // 12/31
      rule({ amount: 100, freq: 'weekly', startDate: '2026-12-04', generated: 1 }), // 12/11、18、25
      rule({ amount: 100, freq: 'weekly', startDate: '2026-12-11', count: 2 }), // 只剩兩次
      rule({ amount: 30000, startDate: '2026-12-25' }, 'income'),
    ])
    expect(s.upcoming).toEqual({ expense: 1200 + 300 + 200, income: 30000, net: 30000 - 1700, count: 7 })
  })

  it('上個月以前漏跑的期數不算進本月', () => {
    const s = run([rule({ startDate: '2026-10-20' })]) // 10/20、11/20 待補記，本月只有 12/20
    expect(s.upcoming).toMatchObject({ expense: 1200, count: 1 })
  })

  it('外幣訂閱換算並加海外手續費；沒有匯率就不計入並回報', () => {
    const usd = rule({ amount: 1000, currency: 'USD' }, 'expense', 'card')
    expect(run([usd], new Map([['USD', 32]])).month.expense).toBe(325) // 10 × 32 × 1.015 = 324.8
    const s = run([usd, rule({ amount: 100 })])
    expect(s.missing).toEqual(['USD'])
    expect(s.month.expense).toBe(100)
    expect(s.count).toBe(1)
  })
})
