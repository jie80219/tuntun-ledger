import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../src/db/schema'
import { makeTx } from '../src/db/factory'
import { confirmTx } from '../src/db/repo'

const add = async (p: object) => {
  const t = makeTx({ bookId: 'b', kind: 'transfer', date: '2026-01-01', amount: 3200, accountId: 'twd', toAccountId: 'usd', status: 'pending', ...p } as Parameters<typeof makeTx>[0])
  await db.transactions.add(t)
  return t.id
}

describe('確認待確認交易', () => {
  beforeEach(() => db.transactions.clear())

  it('金額或轉入金額為 0 時不能確認', async () => {
    const zero = await add({ kind: 'expense', toAccountId: undefined, amount: 0 })
    const noTo = await add({ toAmount: 0 })
    expect(await confirmTx(zero)).toBe(false)
    expect(await confirmTx(noTo)).toBe(false)
    expect((await db.transactions.get(noTo))!.status).toBe('pending')
  })
  it('跨幣別轉帳補上轉入金額後可確認；同幣別轉入跟著實際金額', async () => {
    const cross = await add({ toAmount: 0 })
    expect(await confirmTx(cross, 3300, { toAmount: 10000 })).toBe(true)
    expect(await db.transactions.get(cross)).toMatchObject({ status: 'confirmed', amount: 3300, toAmount: 10000 })
    const same = await add({ toAmount: 3200 })
    expect(await confirmTx(same, 3000, { sameCurrency: true })).toBe(true)
    expect(await db.transactions.get(same)).toMatchObject({ amount: 3000, toAmount: 3000 })
  })
})
