import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NewTxn } from '../frontend/src/api'

vi.stubGlobal('location', { pathname: '/app/index.html' })
const { ApiError } = await import('../frontend/src/api')
const { LocalDb, makeQueue } = await import('../frontend/src/queue')
const { parseTwd, parseTwdOrZero, rfc3339 } = await import('../frontend/src/format')

const lunch: NewTxn = { kind: 'expense', account_id: 'cash', amount_minor: 80, currency: 'TWD', occurred_at: '2027-01-02T12:00:00+08:00' }

describe('自動帳離線佇列', () => {
  let db: InstanceType<typeof LocalDb>
  let n = 0
  beforeEach(() => {
    db = new LocalDb(`q-${n++}`)
  })

  it('斷線保留，重開後用同一把鍵重送，成功就刪除', async () => {
    const keys: string[] = []
    const off = makeQueue(db, async (_b, k) => {
      keys.push(k)
      throw new ApiError('offline', 0)
    })
    await off.add(lunch)
    await expect(off.flush()).rejects.toThrow()
    expect(await off.list()).toHaveLength(1)
    const on = makeQueue(db, async (_b, k) => void keys.push(k))
    expect(await on.flush()).toBe(1)
    expect(keys[0]).toBe(keys[1])
    expect(await on.list()).toHaveLength(0)
  })
  it('登入過期或伺服器錯誤時保留', async () => {
    for (const status of [401, 429, 500]) {
      const q = makeQueue(db, async () => { throw new ApiError('x', status) })
      await q.add(lunch)
      await expect(q.flush()).rejects.toThrow()
      expect((await q.list()).every((i) => !i.error)).toBe(true)
    }
    expect(await db.queue.count()).toBe(3)
  })
  it('被拒絕的留下原因，不擋住後面的', async () => {
    let first = true
    const q = makeQueue(db, async () => {
      if (first) {
        first = false
        throw new ApiError('找不到帳戶', 422)
      }
    })
    await q.add(lunch)
    await new Promise((r) => setTimeout(r, 2))
    await q.add(lunch)
    expect(await q.flush()).toBe(1)
    expect((await q.list()).map((i) => i.error)).toEqual(['找不到帳戶'])
  })
  it('同時觸發多次同步只送一次', async () => {
    let calls = 0
    const q = makeQueue(db, async () => {
      calls++
      await new Promise((r) => setTimeout(r, 5))
    })
    await q.add(lunch)
    await Promise.all([q.flush(), q.flush(), q.flush()])
    expect(calls).toBe(1)
  })
})

it('金額只接受整數，時間帶時區', () => {
  expect(parseTwd('1,234')).toBe(1234)
  for (const t of ['', '0', '1.5', '-1', '1e3', '9999999999999']) expect(parseTwd(t)).toBeNull()
  expect(parseTwdOrZero('')).toBe(0)
  expect(parseTwdOrZero('x')).toBeNull()
  expect(rfc3339('2027-01-02T12:30')).toMatch(/^2027-01-02T12:30:00[+-]\d\d:\d\d$/)
})
