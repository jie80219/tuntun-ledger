import { beforeEach, describe, expect, it } from 'vitest'
import { makeLedger, moveLines, normalizeUrl, parseAmount } from '../src/ledger/client'

describe('金額解析', () => {
  it('不經過浮點數', () => {
    expect(parseAmount('1.15', 'USD')).toBe(115)
    expect(parseAmount('4.35', 'USD')).toBe(435)
    expect(parseAmount('1,234.5', 'USD')).toBe(123450)
    expect(parseAmount('120', 'TWD')).toBe(120)
  })
  it('拒絕不合理的輸入', () => {
    for (const t of ['', '0', '-5', '1e3', 'abc', '1.', '9999999999999']) expect(parseAmount(t, 'TWD')).toBeNull()
    expect(parseAmount('1.5', 'TWD')).toBeNull()
    expect(parseAmount('1.234', 'USD')).toBeNull()
  })
})

it('分錄借貸平衡', () => {
  expect(moveLines('cash', 'food', 10)).toEqual([{ account_id: 'food', amount: 10 }, { account_id: 'cash', amount: -10 }])
})

it('只接受 https，本機開發除外', () => {
  expect(normalizeUrl(' https://a.example/x ')).toBe('https://a.example')
  expect(normalizeUrl('http://localhost:8080')).toBe('http://localhost:8080')
  expect(() => normalizeUrl('http://a.example')).toThrow('https')
  expect(() => normalizeUrl('abc')).toThrow('網址')
})

describe('寫入', () => {
  let data: Map<string, string>
  let keys: string[]
  let reply: () => Response
  const json = (v: unknown, status = 200) => () => new Response(JSON.stringify(v), { status })
  const make = () =>
    makeLedger(
      { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) },
      async (_u, init) => {
        const k = (init?.headers as Record<string, string>)['idempotency-key']
        if (k) keys.push(k)
        return reply()
      },
    )
  const entry = { date: '2027-01-02', currency: 'TWD', note: '', lines: moveLines('a', 'b', 1) }
  beforeEach(async () => {
    data = new Map()
    keys = []
    reply = json([])
    await make().connect('https://a.example', 'token')
  })

  it('斷線後重開 App，用同一把 key 重送', async () => {
    reply = () => { throw new TypeError('offline') }
    await expect(make().addEntry(entry)).rejects.toMatchObject({ uncertain: true })
    const reopened = make()
    expect(reopened.hasPending()).toBe(true)
    await expect(reopened.addEntry(entry)).rejects.toThrow('上一筆')
    reply = json({ id: 'x' })
    expect(await reopened.flush()).toBe(true)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    expect(reopened.hasPending()).toBe(false)
  })
  it('伺服器錯誤或金鑰失效時保留待送', async () => {
    for (const status of [500, 502, 401]) {
      reply = json({ error: 'x' }, status)
      const api = make()
      await expect(api.hasPending() ? api.flush() : api.addEntry(entry)).rejects.toThrow()
      expect(api.hasPending()).toBe(true)
    }
  })
  it('明確被拒絕就不再重送', async () => {
    reply = json({ error: '借貸不平衡' }, 422)
    const api = make()
    await expect(api.addEntry(entry)).rejects.toThrow('借貸不平衡')
    expect(api.hasPending()).toBe(false)
  })
  it('金鑰錯誤時不儲存設定', async () => {
    const api = make()
    api.disconnect()
    reply = json({ error: '存取金鑰不正確' }, 401)
    await expect(api.connect('https://a.example', 'bad')).rejects.toThrow('金鑰')
    expect(api.config()).toBeNull()
  })
})
