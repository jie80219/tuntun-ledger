import Dexie from 'dexie'
import { describe, expect, it } from 'vitest'
import { LedgerDB, migrateLegacyDb } from '../src/db/schema'
import { account, freshDb } from './helpers'

describe('改名後的資料庫搬移', () => {
  it('新資料庫是空的時，複製舊資料庫的資料', async () => {
    const old = new LedgerDB('canned-ledger')
    await old.books.put({ id: 'b', name: '日常', currency: 'TWD', icon: '🥫', color: '#888', sortOrder: 0, updatedAt: 0 } as never)
    await old.accounts.put(account({ id: 'bank' }))
    old.close()

    const d = freshDb()
    expect(await migrateLegacyDb(d)).toBe(true)
    expect(await d.books.count()).toBe(1)
    expect((await d.accounts.get('bank'))?.name).toBe('bank')
    // 已經有資料就不再搬
    expect(await migrateLegacyDb(d)).toBe(false)
    await new LedgerDB('canned-ledger').delete()
  })

  it('沒有舊資料庫時什麼都不做', async () => {
    expect(await migrateLegacyDb(freshDb())).toBe(false)
  })
})

it('舊版資料庫（v3）升級後帳目不變，發票鍵改成分帳本', async () => {
  const name = `v3-${Math.random()}`
  const old = new Dexie(name)
  old.version(3).stores({
    books: 'id, sortOrder',
    accounts: 'id, bookId, type, sortOrder',
    categories: 'id, bookId, kind, parentId, sortOrder',
    transactions: 'id, bookId, date, accountId, toAccountId, categoryId, kind, [bookId+date], recurringId, status, &autoKey',
    recurring: 'id, bookId',
    budgets: 'id, bookId, categoryId',
    fxRates: '[base+quote+date], date',
    meta: 'key',
    assets: 'id',
    goals: 'id, bookId, accountId',
  })
  const rows = [
    { id: '1', bookId: 'b', date: '2026-12-01', amount: 5, accountId: 'a', autoKey: 'inv:AB12345678' },
    { id: '2', bookId: 'b', date: '2026-12-01', amount: 6, accountId: 'a', autoKey: 'r:x:2026-12-01' },
    { id: '3', bookId: 'b', date: '2026-12-01', amount: 7, accountId: 'a' },
  ]
  await old.table('transactions').bulkAdd(rows)
  old.close()
  const d = new LedgerDB(name)
  expect(await d.transactions.orderBy('id').toArray()).toEqual([{ ...rows[0], autoKey: 'inv:b:AB12345678' }, rows[1], rows[2]])
  expect(await d.shares.count()).toBe(0)
  d.close()
})
