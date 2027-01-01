import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../src/db/schema'
import { ensureSeed } from '../src/db/seed'
import { exportBackup, importBackup } from '../src/io/backup'
import { connectInbox, disconnectInbox, getInbox, pullInbox } from '../src/io/inbox'
import { getTodos } from '../src/io/notifyImport'
import { createShared } from '../src/sync/share'
import { account } from './helpers'
import { makeServer } from './server'

let s: Awaited<ReturnType<typeof makeServer>>
let book: string
const toasts: string[] = []
const ui = { autoBookId: '', bookId: '', locked: false, notify: (m: string) => void toasts.push(m), setAutoSetup() {} }
const post = async (code: string, text: string, test = '') => {
  const r = await s.fetcher('https://sync.test/v1/notify', { method: 'POST', body: JSON.stringify({ code, text, test }) })
  return { status: r.status, body: (await r.json()) as { message?: string; error?: string } }
}
const at = (d: number, h: number, m = 0, sec = 0) => new Date(2026, 11, d, h, m, sec).getTime()
const count = (t: string) => s.raw.exec(`SELECT COUNT(*) FROM ${t}`)[0].values[0][0]
const txs = async () => (await db.transactions.toArray()).sort((x, y) => x.createdAt - y.createdAt)

describe('背景收通知', () => {
  beforeEach(async () => {
    s = await makeServer()
    await Promise.all(db.tables.map((t) => t.clear()))
    book = await ensureSeed()
    ui.bookId = ui.autoBookId = book
    ui.locked = false
    toasts.length = 0
    await db.accounts.add(account({ id: 'esun', bookId: book, name: '玉山銀行' }))
  })

  it('沒有連線時不發出請求', async () => {
    await pullInbox(ui, s.api)
    expect(s.state.requests).toBe(0)
  })

  it('連續多筆一次記好，日期是收到的時間，取走後中繼站不留', async () => {
    const { code } = await connectInbox(s.api)
    const buy = '玉山銀行 消費通知 在全家消費NT$60元'
    s.state.now = at(30, 23, 50); expect(await post(code, buy)).toEqual({ status: 200, body: {} })
    s.state.now = at(31, 8, 0); await post(code, buy) // 隔天同店同額是另一筆
    s.state.now = at(31, 8, 1); await post(code, buy) // 一分鐘內重送
    s.state.now = at(31, 9, 0); await post(code, '玉山銀行 入帳通知 朋友轉入NT$500元')
    expect(await pullInbox(ui, s.api)).toBe(3)
    expect((await txs()).map((t) => [t.date, t.kind, t.amount, t.accountId])).toEqual([
      ['2026-12-30', 'expense', 60, 'esun'], ['2026-12-31', 'expense', 60, 'esun'], ['2026-12-31', 'income', 500, 'esun'],
    ])
    expect(toasts).toEqual(['已自動記 3 筆'])
    expect(count('notes')).toBe(0)
  })

  it('中繼站資料庫裡沒有明文、連線碼和取件碼', async () => {
    const box = await connectInbox(s.api)
    await post(box.code, '玉山銀行 在秘密商店消費NT$777元')
    const dump = JSON.stringify([s.raw.exec('SELECT * FROM notes'), s.raw.exec('SELECT * FROM inboxes')])
    for (const x of ['秘密', '777', box.code.slice(4), box.token, box.priv.d!]) expect(dump).not.toContain(x)
  })

  it('連線碼只能投遞，不能讀取、確認或刪除', async () => {
    const box = await connectInbox(s.api)
    const bad = { id: box.id, token: box.code.slice(4) }
    await expect(s.api.inboxPull(bad, 0)).rejects.toThrow('unauthorized')
    await expect(s.api.inboxAck(bad, 99)).rejects.toThrow('unauthorized')
    await expect(s.api.inboxDelete(bad)).rejects.toThrow('unauthorized')
    expect((await post('TTN-' + 'x'.repeat(43), '玉山銀行 消費1元')).body.message).toContain('重新複製')
    expect((await post('', '玉山銀行 消費1元')).body.message).toContain('重新複製')
  })

  it('測試只確認連線，不記帳', async () => {
    const { code } = await connectInbox(s.api)
    expect((await post(` ${code}\n`, '測試銀行 信用卡 消費100元', '測試銀行 信用卡 消費100元')).body.message).toContain('連線成功')
    await pullInbox(ui, s.api)
    expect(await db.transactions.count()).toBe(0)
    expect((await getInbox())!.testedAt).toBeTruthy()
  })

  it('取件後回應遺失或中途斷線，重來不會重複記', async () => {
    const { code } = await connectInbox(s.api)
    await post(code, '玉山銀行 在全家消費NT$60元')
    await pullInbox(ui, { ...s.api, inboxAck: async () => { throw new Error('斷線') } })
    expect(count('notes')).toBe(1)
    await pullInbox(ui, s.api)
    // 連進度都沒存到的情況
    await post(code, '玉山銀行 在全聯消費NT$70元')
    await pullInbox(ui, { ...s.api, inboxAck: async () => { throw new Error('斷線') } })
    await db.meta.put({ key: 'inbox', value: { ...(await getInbox())!, cursor: 0 } })
    await pullInbox(ui, s.api)
    expect((await txs()).map((t) => t.amount)).toEqual([60, 70])
  })

  it('超過一頁也會全部取回', async () => {
    const { code } = await connectInbox(s.api)
    for (let i = 1; i <= 130; i++) await post(code, `玉山銀行 在全家消費NT$${i}元`)
    expect(await pullInbox(ui, s.api)).toBe(130)
    expect(count('notes')).toBe(0)
  })

  it('缺資料的放進待補；上鎖時提示不含金額', async () => {
    const { code } = await connectInbox(s.api)
    await post(code, '某某銀行 在全家消費NT$60元')
    await pullInbox(ui, s.api)
    expect(await getTodos(book)).toHaveLength(1)
    ui.locked = true
    await post(code, '玉山銀行 在全家消費NT$60元')
    await pullInbox(ui, s.api)
    expect(toasts).toEqual(['1 則待補', '已自動記 1 筆'])
  })

  it('停在共用帳本時仍記到個人帳本', async () => {
    const shared = await createShared({ name: '我們家', icon: '', currency: 'TWD', myName: '小安' }, { db, api: s.api })
    ui.bookId = ui.autoBookId = shared
    const { code } = await connectInbox(s.api)
    await post(code, '玉山銀行 在全家消費NT$60元')
    await pullInbox(ui, s.api)
    expect((await txs()).map((t) => t.bookId)).toEqual([book])
  })

  it('私鑰不進備份，還原備份後捷徑仍然連著', async () => {
    const box = await connectInbox(s.api)
    const b = await exportBackup()
    expect(JSON.stringify(b)).not.toContain(box.priv.d!)
    await importBackup(b, 'overwrite')
    expect((await getInbox())!.id).toBe(box.id)
    b.tables.meta!.push({ key: 'inbox', value: { id: 'fake' } })
    await importBackup(b, 'merge')
    expect((await getInbox())!.id).toBe(box.id)
  })

  it('中斷後連線碼失效並清掉未取走的通知', async () => {
    const { code } = await connectInbox(s.api)
    await post(code, '玉山銀行 在全家消費NT$60元')
    await disconnectInbox(s.api)
    expect([count('notes'), count('inboxes'), await getInbox()]).toEqual([0, 0, null])
    expect((await post(code, '玉山銀行 消費1元')).status).toBe(404)
    expect((await connectInbox(s.api)).code).not.toBe(code)
  })

  it('塞滿會回報，30 天沒取走會清掉', async () => {
    const { code } = await connectInbox(s.api)
    s.state.now = at(1, 0)
    for (let i = 0; i < 300; i++) await post(code, `玉山銀行 消費${i + 1}元`)
    expect((await post(code, '玉山銀行 消費1元')).body.message).toContain('打開囤囤帳')
    s.state.now = at(1, 0) + 31 * 86_400_000
    expect((await post(code, '玉山銀行 消費1元')).status).toBe(200)
    expect(count('notes')).toBe(1)
  })
})
