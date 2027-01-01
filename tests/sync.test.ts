import { beforeEach, describe, expect, it } from 'vitest'
import { makeTx } from '../src/db/factory'
import type { LedgerDB } from '../src/db/schema'
import { createBook, ensureSeed } from '../src/db/seed'
import { exportBackup, importBackup } from '../src/io/backup'
import { loadProgress } from '../src/db/progress'
import { netBalances, resizeSplit, whoOwesWhom } from '../src/domain/debts'
import { runScheduler } from '../src/domain/scheduler'
import { keepMine, keepTheirs, localChanges, syncBook } from '../src/sync/engine'
import { createInvite, createShared, joinShared, leaveShared, recoveryOf, removeMember, shareTx } from '../src/sync/share'
import { credit, freshDb } from './helpers'
import { makeServer } from './server'

let s: Awaited<ReturnType<typeof makeServer>>
let a: LedgerDB
let b: LedgerDB
let book: string
const sync = (d: LedgerDB) => syncBook(book, { db: d, api: s.api })
const on = (d: LedgerDB) => ({ db: d, api: s.api })

async function pair() {
  s = await makeServer()
  a = freshDb()
  b = freshDb()
  await ensureSeed(a)
  await ensureSeed(b)
  book = await createShared({ name: '我們家', icon: '🏠', currency: 'TWD', myName: '小安' }, on(a))
  const { code } = await createInvite(book, on(a))
  expect(await joinShared(`來記帳 https://x.test/#/join/${code} 點開就好`, '小寶', on(b))).toBe(book)
  await sync(a)
}
async function add(d: LedgerDB, p: Partial<Parameters<typeof makeTx>[0]> = {}) {
  const acc = (await d.accounts.where('bookId').equals(book).first())!
  const tx = makeTx({ bookId: book, kind: 'expense', date: '2026-12-01', amount: 100, accountId: acc.id, note: '', ...p })
  await d.transactions.add(tx)
  return tx.id
}
const notes = async (d: LedgerDB) => (await d.transactions.where('bookId').equals(book).toArray()).map((t) => `${t.note}${t.amount}`).sort()
/** 兩支手機的共用資料要一模一樣 */
async function same() {
  for (const t of ['accounts', 'categories', 'transactions', 'settlements'] as const) {
    const [x, y] = await Promise.all([a, b].map(async (d) => (await d.table(t).where('bookId').equals(book).sortBy('id')).map(({ updatedAt: _, ...r }: any) => r)))
    expect(x, t).toEqual(y)
  }
  expect(await localChanges(a, (await a.shares.get(book))!)).toEqual([])
  expect(await localChanges(b, (await b.shares.get(book))!)).toEqual([])
}

describe('兩支手機同步', () => {
  beforeEach(pair)

  it('加入後拿到一樣的帳戶、分類和成員', async () => {
    await same()
    expect((await b.books.get(book))!.name).toBe('我們家')
    for (const d of [a, b]) expect((await d.members.where('bookId').equals(book).toArray()).map((m) => `${m.name}${m.role}`).sort()).toEqual(['小安owner', '小寶member'].sort())
  })

  it('新增、修改、刪除都會到對方手機，並記下是誰記的', async () => {
    const id = await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    expect(await notes(b)).toEqual(['晚餐100'])
    expect((await b.transactions.get(id))!.createdBy).toBe((await a.shares.get(book))!.memberId)
    await b.transactions.update(id, { amount: 250 })
    await sync(b); await sync(a)
    expect(await notes(a)).toEqual(['晚餐250'])
    await a.transactions.delete(id)
    await sync(a); await sync(b)
    expect(await notes(b)).toEqual([])
    await same()
  })

  it('離線時各自新增，連上後兩筆都在', async () => {
    s.state.offline = true
    await add(a, { note: '早餐' }); await add(b, { note: '午餐' })
    expect(await sync(a)).toBe('error')
    expect((await a.shares.get(book))!.error).toContain('網路')
    s.state.offline = false
    await sync(a); await sync(b); await sync(a)
    expect(await notes(a)).toEqual(['午餐100', '早餐100'])
    expect((await a.shares.get(book))!.error).toBeUndefined()
    await same()
  })

  it('同時改同一筆：先用先送出的，另一個版本留著可以選回來', async () => {
    const id = await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    await a.transactions.update(id, { amount: 300, updatedAt: 1 })
    await b.transactions.update(id, { amount: 500, updatedAt: 9e15 }) // 手機時間錯得離譜也不影響
    await sync(a); await sync(b)
    expect(await notes(b)).toEqual(['晚餐300'])
    const c = (await b.conflicts.toArray())[0]
    expect(c.mine.amount).toBe(500)
    await keepMine(c, b)
    await sync(b); await sync(a)
    expect(await notes(a)).toEqual(['晚餐500'])
    expect(await b.conflicts.count()).toBe(0)
    await same()
  })

  it('對方刪掉我正在改的那筆：不會默默消失', async () => {
    const id = await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    await a.transactions.delete(id)
    await b.transactions.update(id, { amount: 500 })
    await sync(a); await sync(b)
    const c = (await b.conflicts.toArray())[0]
    expect(c.mine.amount).toBe(500)
    await keepTheirs(c, b)
    await same()
    expect(await notes(b)).toEqual([])
  })

  it('我刪掉、對方改了內容：保留對方的修改', async () => {
    const id = await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    await a.transactions.update(id, { amount: 500 })
    await b.transactions.delete(id)
    await sync(a); await sync(b); await sync(a)
    expect(await notes(b)).toEqual(['晚餐500'])
    await same()
  })

  it('送出後斷線沒收到回應，重送不會重複', async () => {
    await add(a, { note: '晚餐' })
    const api = { ...s.api, push: async (...x: Parameters<typeof s.api.push>) => ((s.state.dropResponse = true), s.api.push(...x)) }
    expect(await syncBook(book, { db: a, api })).toBe('error')
    await sync(a); await sync(b)
    expect(await notes(b)).toEqual(['晚餐100'])
    expect(await a.conflicts.count()).toBe(0)
    await same()
  })

  it('大量資料會分批，離線很久回來也追得上', async () => {
    for (let i = 0; i < 430; i++) await add(a, { amount: i + 1 })
    await sync(a); await sync(b)
    expect(await b.transactions.where('bookId').equals(book).count()).toBe(430)
    await same()
  })

  it('兩支手機各自產生同一筆自動交易，只留一筆', async () => {
    await add(a, { note: '房租', autoKey: 'r:rule:2026-12-01' })
    await add(b, { note: '房租', autoKey: 'r:rule:2026-12-01' })
    for (const d of [a, b, a, b]) await sync(d)
    expect(await notes(a)).toEqual(['房租100'])
    await same()
  })

  it('對方的發票剛好也在我的個人帳本：兩邊都保留', async () => {
    const mine = (await b.accounts.filter((x) => x.bookId !== book).first())!
    await b.transactions.add(makeTx({ bookId: mine.bookId, kind: 'expense', date: '2026-12-01', amount: 100, accountId: mine.id, autoKey: 'inv:AB1' }))
    await add(a, { note: '發票', autoKey: 'inv:AB1' })
    for (const d of [a, b, a, b]) await sync(d)
    expect(await notes(a)).toEqual(['發票100'])
    expect(await notes(b)).toEqual(['發票100'])
    expect(await b.transactions.where('bookId').equals(mine.bookId).count()).toBe(1)
  })

  it('共用信用卡的自動繳款只由擁有者產生', async () => {
    const [bank, card] = ['bank', 'card']
    const base = { bookId: book, currency: 'TWD', initialBalance: 0, icon: '', color: '', includeInNetWorth: true, sortOrder: 5, updatedAt: 0 }
    await a.accounts.bulkAdd([
      { ...base, id: bank, name: '銀行', type: 'bank' },
      { ...base, id: card, name: '卡', type: 'credit', credit: credit({ payFromAccountId: bank, autopaySince: '2026-11-01' }) },
    ])
    await add(a, { accountId: card, date: '2026-11-20', amount: 900 })
    await sync(a); await sync(b)
    expect((await runScheduler({ db: b, today: '2026-12-25' })).created).toBe(0)
    expect((await runScheduler({ db: a, today: '2026-12-25' })).created).toBe(1)
  })
})

describe('隱私與權限', () => {
  beforeEach(pair)
  const dump = () => JSON.stringify(['books', 'members', 'invites', 'entities'].map((t) => s.raw.exec(`SELECT * FROM ${t}`)))

  it('中繼站只有密文；個人帳本完全不上傳', async () => {
    const mine = (await a.accounts.filter((x) => x.bookId !== book).first())!
    const priv = makeTx({ bookId: mine.bookId, kind: 'expense', date: '2026-12-01', amount: 7777, accountId: mine.id, note: '秘密禮物' })
    await a.transactions.add(priv)
    await add(a, { note: '共同晚餐', amount: 4321 })
    await sync(a)
    const text = dump()
    for (const w of ['秘密禮物', '共同晚餐', '4321', '7777', '我們家', '小安', '共同支出', priv.id, mine.bookId, mine.id]) expect(text, w).not.toContain(w)
    const share = (await a.shares.get(book))!
    expect(text).not.toContain(share.key)
    expect(text).not.toContain(share.token)
  })

  it('沒有共用帳本時不會連線', async () => {
    const d = freshDb()
    const id = await ensureSeed(d)
    const n = s.state.requests
    expect(await syncBook(id, { db: d, api: s.api })).toBe('none')
    expect(s.state.requests).toBe(n)
  })

  it('被竄改或搬移的密文不會寫進帳本', async () => {
    const x = await add(a, { note: '甲' }); const y = await add(a, { note: '乙' })
    await sync(a)
    const original = s.raw.exec('SELECT ct FROM entities WHERE id = ?', [y])[0].values[0][0]
    s.raw.run('UPDATE entities SET ct = (SELECT ct FROM entities WHERE id = ?) WHERE id = ?', [x, y])
    await sync(b)
    expect(await notes(b)).toEqual(['甲100'])
    expect((await b.shares.get(book))!.error).toContain('讀不到')
    // 其他資料照常同步，壞掉的那筆恢復後會自動補上
    await add(b, { note: '丙' })
    await sync(b); await sync(a)
    expect(await notes(a)).toEqual(['丙100', '乙100', '甲100'].sort())
    s.raw.run('UPDATE entities SET ct = ? WHERE id = ?', [original, y])
    await sync(b)
    expect(await notes(b)).toEqual(['丙100', '乙100', '甲100'].sort())
    expect((await b.shares.get(book))!.error).toBeUndefined()
  })

  it('邀請只能用一次、會過期，錯的碼不能用', async () => {
    const c = freshDb()
    const { code } = await createInvite(book, on(a))
    await expect(joinShared(code.slice(0, -4) + 'AAAA', '路人', on(c))).rejects.toThrow('invite_not_found')
    await joinShared(code, '小丙', on(c))
    const other = await createInvite(book, on(a))
    s.state.now = Date.now() + 25 * 3600_000
    await expect(joinShared(other.code, '路人', on(freshDb()))).rejects.toThrow('invite_expired')
    await expect(joinShared('亂打的', '路人', on(freshDb()))).rejects.toThrow('invite_not_found')
  })

  it('別支手機拿用過的邀請會被拒絕', async () => {
    const { code } = await createInvite(book, on(a))
    const { inviteKeys, randomB64 } = await import('../src/sync/crypto')
    const k = await inviteKeys(code)
    const cred = () => ({ inviteId: k.inviteId, auth: k.auth, memberId: crypto.randomUUID(), token: randomB64(32) })
    const first = cred()
    await s.api.redeem(first)
    await expect(s.api.redeem(first)).resolves.toBeTruthy()
    await expect(s.api.redeem({ ...first, token: randomB64(32) })).rejects.toThrow('invite_used')
    await expect(s.api.redeem(cred())).rejects.toThrow('invite_used')
  })

  it('成員不能邀請、踢人、解散或改別人的名字；外人讀不到', async () => {
    const [sa, sb] = [(await a.shares.get(book))!, (await b.shares.get(book))!]
    await expect(createInvite(book, on(b))).rejects.toThrow('forbidden')
    await expect(removeMember(book, sa.memberId, on(b))).rejects.toThrow('forbidden')
    await expect(s.api.dissolve(sb)).rejects.toThrow('forbidden')
    await expect(s.api.push(sb, [{ type: 'member', id: sa.memberId, baseRev: 1, deleted: false, ct: 'a.b' }])).rejects.toThrow('forbidden')
    await expect(s.api.pull({ ...sb, token: sa.token }, 0)).rejects.toThrow('unauthorized')
  })

  it('移除成員後對方停止同步，帳本留作自己的副本', async () => {
    await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    await removeMember(book, (await b.shares.get(book))!.memberId, on(a))
    await add(a, { note: '之後' })
    await sync(a)
    expect(await sync(b)).toBe('detached')
    expect(await notes(b)).toEqual(['晚餐100'])
    expect(await b.shares.count()).toBe(0)
    expect(await sync(a)).toBe('ok')
  })

  it('成員離開後紀錄留下；擁有者停止共用後兩邊各留一份', async () => {
    await add(b, { note: '離線記的' })
    await leaveShared(book, on(b))
    await sync(a)
    expect(await notes(a)).toEqual(['離線記的100'])
    await leaveShared(book, on(a))
    expect(await notes(a)).toEqual(['離線記的100'])
    expect(s.raw.exec('SELECT COUNT(*) FROM entities')[0].values[0][0]).toBe(0)
  })

  it('復原碼可以在新手機拿回同一個身分', async () => {
    await add(a, { note: '晚餐' })
    await sync(a)
    const c = freshDb()
    await joinShared(recoveryOf((await a.shares.get(book))!), '', on(c))
    expect(await c.transactions.count()).toBe(1)
    const share = (await c.shares.get(book))!
    expect([share.role, share.memberId]).toEqual(['owner', (await a.shares.get(book))!.memberId])
    expect((await c.members.get(share.memberId))!.name).toBe('小安')
  })

  it('不允許的網站拿不到跨網域許可', async () => {
    const { handle } = await import('../server/src/index')
    const req = (o: string) => handle(new Request('https://sync.test/v1/books', { method: 'OPTIONS', headers: { origin: o } }), s.env)
    expect((await req('https://app.test')).headers.get('access-control-allow-origin')).toBe('https://app.test')
    expect((await req('https://evil.test')).headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('審查時找到的問題', () => {
  beforeEach(pair)

  it('離開期間記的私人帳目，重新加入也不會上傳', async () => {
    await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    await leaveShared(book, on(b))
    const mine = await add(b, { note: '秘密' })
    await b.recurring.add({ id: crypto.randomUUID(), bookId: book, name: '房租', template: { kind: 'expense', accountId: (await b.transactions.get(mine))!.accountId, note: '' }, amount: 1, currency: 'TWD', fxMode: 'auto', freq: 'monthly', interval: 1, startDate: '2030-01-01', generated: 0, active: true, updatedAt: 0 })
    await b.meta.put({ key: `rules:${book}`, value: [] })
    await joinShared((await createInvite(book, on(a))).code, '小寶', on(b))
    await sync(b); await sync(a)
    expect(await notes(a)).toEqual(['晚餐100'])
    expect(await notes(b)).toEqual(['晚餐100'])
    await same()
    // 私人副本完整留著，帳戶和週期規則的關聯也對
    const copy = (await b.books.filter((x) => x.name === '我們家（我的副本）').first())!
    const txs = await b.transactions.where('bookId').equals(copy.id).toArray()
    expect(txs.map((t) => t.note).sort()).toEqual(['晚餐', '秘密'].sort())
    for (const t of txs) expect((await b.accounts.get(t.accountId))!.bookId).toBe(copy.id)
    expect((await b.accounts.get((await b.recurring.toArray())[0].template.accountId))!.bookId).toBe(copy.id)
    expect(await b.meta.get(`rules:${copy.id}`)).toBeTruthy()
  })

  it('有還沒選的衝突時不能離開；被移除時版本仍留著', async () => {
    const id = await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    await a.transactions.update(id, { amount: 5 }); await b.transactions.update(id, { amount: 7 })
    await sync(a); await sync(b)
    await expect(leaveShared(book, on(b))).rejects.toThrow('選好版本')
    await removeMember(book, (await b.shares.get(book))!.memberId, on(a))
    expect(await sync(b)).toBe('detached')
    expect((await b.conflicts.toArray())[0].mine.amount).toBe(7)
  })

  it.each(['dissolve', 'remove'] as const)('送出途中剛好被停止共用或移除（%s），資料不會寫進中繼站', async (how) => {
    await add(b, { note: '晚餐' })
    const [sa, sb] = [(await a.shares.get(book))!, (await b.shares.get(book))!]
    const batch = s.env.DB.batch
    s.env.DB.batch = async (list) => {
      s.env.DB.batch = batch
      await (how === 'dissolve' ? s.api.dissolve(sa) : s.api.remove(sa, sb.memberId))
      return batch(list)
    }
    const before = s.raw.exec('SELECT COUNT(*) FROM entities')[0].values[0][0]
    expect(await sync(b)).toBe('detached')
    expect(s.raw.exec('SELECT COUNT(*) FROM entities')[0].values[0][0]).toBe(how === 'dissolve' ? 0 : before)
    expect(await notes(b)).toEqual(['晚餐100'])
  })

  it('新增已送達但沒收到回應，接著刪除或修改都算數', async () => {
    const gone = await add(a, { note: '刪掉' }); const edit = await add(a, { note: '改掉' })
    const api = { ...s.api, push: async (...x: Parameters<typeof s.api.push>) => ((s.state.dropResponse = true), s.api.push(...x)) }
    expect(await syncBook(book, { db: a, api })).toBe('error')
    await a.transactions.delete(gone)
    await a.transactions.update(edit, { amount: 200 })
    await sync(a); await sync(b)
    expect(await notes(a)).toEqual(['改掉200'])
    expect(await notes(b)).toEqual(['改掉200'])
    expect(await a.conflicts.count()).toBe(0)
    await same()
  })

  it('均分同步後改金額，仍然是均分', async () => {
    const [ida, idb] = [(await a.shares.get(book))!.memberId, (await b.shares.get(book))!.memberId]
    const id = await add(a, { amount: 3, split: { payerId: ida, shares: [{ memberId: ida, amount: 2 }, { memberId: idb, amount: 1 }] } })
    await sync(a); await sync(b)
    const got = (await b.transactions.get(id))!
    expect(resizeSplit(3, 6, got.split!).shares.map((x) => x.amount)).toEqual([3, 3])
  })

  it('同一筆分享到兩本共用帳本，再分享是更新不是重複', async () => {
    const second = await createShared({ name: '室友', icon: '', currency: 'TWD', myName: '小安' }, on(a))
    const acc = (await a.accounts.filter((x) => x.type === 'bank').first())!
    const tx = makeTx({ bookId: acc.bookId, kind: 'expense', date: '2026-12-01', amount: 90, accountId: acc.id })
    await a.transactions.add(tx)
    expect([await shareTx(tx.id, book, { db: a }), await shareTx(tx.id, second, { db: a }), await shareTx(tx.id, book, { db: a })]).toEqual(['created', 'created', 'updated'])
    expect(await a.transactions.where('bookId').equals(book).count()).toBe(1)
  })

  it('只有共用帳本時，通知會記到新建的個人帳本', async () => {
    const { db } = await import('../src/db/schema')
    const { autoBook } = await import('../src/io/autoBook')
    const only = await createShared({ name: '我們家', icon: '', currency: 'TWD', myName: '小安' }, { db, api: s.api })
    const id = await autoBook({ autoBookId: only, bookId: only })
    expect(id).not.toBe(only)
    expect((await db.books.get(id))!.name).toBe('日常')
    expect(await autoBook({ autoBookId: '', bookId: only })).toBe(id)
  })

  it('開著編輯畫面時對方改了：不覆蓋，兩個版本都留著', async () => {
    const { db } = await import('../src/db/schema')
    const { saveEdit } = await import('../src/db/repo')
    const shared = (await db.shares.toArray())[0].bookId
    const acc = (await db.accounts.where('bookId').equals(shared).first())!
    const tx = makeTx({ bookId: shared, kind: 'expense', date: '2026-12-01', amount: 100, accountId: acc.id })
    await db.transactions.add(tx)
    expect(await saveEdit({ ...tx, amount: 110 }, tx)).toBe('saved')
    const opened = (await db.transactions.get(tx.id))!
    await db.transactions.update(tx.id, { amount: 500 })
    expect(await saveEdit({ ...opened, note: '舊畫面' }, opened)).toBe('conflict')
    expect((await db.transactions.get(tx.id))!.amount).toBe(500)
    expect((await db.conflicts.get(tx.id))!.mine.note).toBe('舊畫面')
    await db.transactions.delete(tx.id)
    expect(await saveEdit({ ...opened, note: '復活' }, opened)).toBe('conflict')
    expect(await db.transactions.get(tx.id)).toBeUndefined()
  })

  it('舊的發票鍵升級後分帳本', async () => {
    const d = freshDb()
    const bk = await createBook({ name: '日常', currency: 'TWD', icon: '' }, d)
    const acc = (await d.accounts.toArray())[0]
    const old = await exportBackup(d)
    old.tables.transactions = [makeTx({ bookId: bk.id, kind: 'expense', date: '2026-12-01', amount: 1, accountId: acc.id, autoKey: 'inv:AB1' })]
    await importBackup(old, 'overwrite', d)
    expect((await d.transactions.toArray())[0].autoKey).toBe(`inv:${bk.id}:AB1`)
  })
})

describe('不影響原本的功能', () => {
  beforeEach(pair)

  it('備份不含共用帳本；覆蓋還原不會清掉大家的帳', async () => {
    await add(a, { note: '晚餐' })
    const old = await exportBackup(a)
    expect(JSON.stringify(old)).not.toContain(book)
    await sync(a)
    await importBackup(old, 'overwrite', a)
    expect(await notes(a)).toEqual(['晚餐100'])
    expect(await localChanges(a, (await a.shares.get(book))!)).toEqual([])
    await sync(b)
    expect(await notes(b)).toEqual(['晚餐100'])
  })

  it('共用前的舊備份也不能蓋掉共用帳本', async () => {
    const d = freshDb()
    const bk = await createBook({ id: book, name: '舊的', currency: 'TWD', icon: '' }, d)
    await importBackup(await exportBackup(d), 'merge', a)
    expect((await a.books.get(bk.id))!.name).toBe('我們家')
  })

  it('別人記的不算我的成就', async () => {
    await add(a, { note: '晚餐' })
    await sync(a); await sync(b)
    expect((await loadProgress(b)).facts.txCount).toBe(0)
    expect((await loadProgress(a)).facts.txCount).toBe(1)
  })
})

describe('拆帳與分享', () => {
  beforeEach(pair)

  it('個人支出分享到共用帳本：均分、不帶私人資訊，再按一次是更新', async () => {
    const mine = (await a.accounts.filter((x) => x.type === 'credit').first())!
    const cat = (await a.categories.filter((c) => c.bookId === mine.bookId && c.name === '晚餐').first())!
    const tx = makeTx({ bookId: mine.bookId, kind: 'expense', date: '2026-12-01', amount: 301, accountId: mine.id, categoryId: cat.id, note: '火鍋', invoiceNo: 'AB12345678', autoKey: 'n:x' })
    await a.transactions.add(tx)
    expect(await shareTx(tx.id, book, { db: a })).toBe('created')
    await sync(a); await sync(b)
    const got = (await b.transactions.where('bookId').equals(book).toArray())[0]
    expect([got.amount, got.note, got.invoiceNo, got.autoKey]).toEqual([301, '火鍋', undefined, undefined])
    expect((await b.categories.get(got.categoryId!))!.name).toBe('晚餐')
    const [ida, idb] = [(await a.shares.get(book))!.memberId, (await b.shares.get(book))!.memberId]
    const debts = async (d: LedgerDB) => whoOwesWhom(netBalances(await d.transactions.where('bookId').equals(book).toArray(), await d.settlements.toArray()))
    expect(await debts(b)).toEqual([{ from: idb, to: ida, amount: 150 }])

    await a.transactions.update(tx.id, { amount: 500 })
    expect(await shareTx(tx.id, book, { db: a })).toBe('updated')
    await b.settlements.add({ id: crypto.randomUUID(), bookId: book, from: idb, to: ida, amount: 100, date: '2026-12-02', createdAt: 1, updatedAt: 1 })
    for (const d of [a, b, a]) await sync(d)
    expect(await debts(a)).toEqual([{ from: idb, to: ida, amount: 150 }]) // 500/2 − 100
    await same()
  })
})
