import { db as defaultDb, uid, type LedgerDB } from '../db/schema'
import { createBook } from '../db/seed'
import { makeTx } from '../db/factory'
import type { Member, Share, Transaction } from '../db/types'
import { equalShares, resizeSplit } from '../domain/debts'
import { decrypt, encrypt, inviteKeys, newInviteCode, parseCode, randomB64, recoveryCode, type Credentials } from './crypto'
import { makeApi, SyncError, type Api } from './api'
import { detach, syncBook } from './engine'

interface Opts {
  db?: LedgerDB
  api?: Api
}
const inviteAad = (inviteId: string) => `tuntun1|invite|${inviteId}`
const me = (share: Pick<Share, 'bookId' | 'memberId' | 'role'>, name: string): Member => ({
  id: share.memberId,
  bookId: share.bookId,
  name,
  role: share.role,
  active: true,
  updatedAt: Date.now(),
})

export async function createShared(p: { name: string; icon: string; currency: string; myName: string }, { db = defaultDb, api = makeApi() }: Opts = {}) {
  const cred: Credentials = { bookId: uid(), memberId: uid(), token: randomB64(32), key: randomB64(32) }
  await api.createBook(cred)
  const share: Share = { ...cred, role: 'owner', cursor: 0 }
  await createBook({ id: cred.bookId, name: p.name, icon: p.icon, currency: p.currency }, db, { name: '共同支出', icon: '🏠', includeInNetWorth: false })
  await db.transaction('rw', db.shares, db.members, async () => {
    await db.shares.add(share)
    await db.members.add(me(share, p.myName))
  })
  await syncBook(cred.bookId, { db, api })
  return cred.bookId
}

/** 產生一次性邀請；帳本金鑰先用邀請碼加密，中繼站打不開 */
export async function createInvite(bookId: string, { db = defaultDb, api = makeApi() }: Opts = {}) {
  const share = (await db.shares.get(bookId))!
  const code = newInviteCode()
  const k = await inviteKeys(code)
  const { expiresAt } = await api.invite(share, { inviteId: k.inviteId, auth: k.auth, keyCt: await encrypt(k.wrap, share.key, inviteAad(k.inviteId)) })
  return { code, expiresAt }
}

// 同一個邀請重試時要用同一組憑證，否則回應遺失後會變成「已經用過」
const attempts = new Map<string, { memberId: string; token: string }>()

/**
 * 離開後留下的副本和共用帳本有同樣的 id。重新加入前先換成全新的 id，
 * 否則離開期間記的私人帳目會被當成還沒同步的資料上傳。
 */
export async function forkBook(bookId: string, db: LedgerDB = defaultDb) {
  const tables = [db.accounts, db.categories, db.transactions, db.recurring, db.budgets, db.goals, db.members, db.settlements, db.conflicts]
  await db.transaction('rw', [...tables, db.books, db.meta], async () => {
    const book = await db.books.get(bookId)
    if (!book) return
    const rows = await Promise.all(tables.map((t) => t.where('bookId').equals(bookId).toArray()))
    const ids = new Map([[bookId, uid()]])
    for (const list of rows) for (const r of list) if (!ids.has(r.id)) ids.set(r.id, uid())
    const swap = <T>(v: T): T => JSON.parse(JSON.stringify(v).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? id))
    for (const [i, t] of tables.entries()) {
      await t.bulkDelete(rows[i].map((r) => r.id))
      await (t as typeof db.accounts).bulkAdd(swap(rows[i]) as never)
    }
    await db.books.delete(bookId)
    await db.books.add({ ...swap(book), name: `${book.name}（我的副本）` })
    for (const m of await db.meta.filter((m) => m.key.endsWith(`:${bookId}`)).toArray()) {
      await db.meta.delete(m.key)
      await db.meta.put(swap(m))
    }
  })
}

async function start(share: Share, db: LedgerDB, api: Api, name?: string) {
  await forkBook(share.bookId, db)
  await db.transaction('rw', db.shares, db.members, async () => {
    await db.shares.add(share)
    if (name) await db.members.put(me(share, name))
  })
  await syncBook(share.bookId, { db, api })
  if (!(await db.books.get(share.bookId))) {
    // 沒抓到帳本內容就還原成沒加入，讓使用者重試
    const error = (await db.shares.get(share.bookId))?.error
    await detach(share.bookId, db)
    await db.members.where('bookId').equals(share.bookId).delete()
    throw new Error(error ?? '帳本還沒有資料，請對方先打開囤囤帳同步一次')
  }
  return share.bookId
}

/** 用邀請碼加入，或用復原碼把自己的身分搬到這支手機 */
export async function joinShared(input: string, myName: string, { db = defaultDb, api = makeApi() }: Opts = {}) {
  const p = parseCode(input)
  if (!p) throw new SyncError('invite_not_found')
  if (p.kind === 'recovery') {
    if (await db.shares.get(p.cred.bookId)) return p.cred.bookId
    const { role } = await api.pull(p.cred, Number.MAX_SAFE_INTEGER) // 先確認復原碼有效
    return start({ ...p.cred, role, cursor: 0 }, db, api)
  }
  const k = await inviteKeys(p.code)
  const cred = attempts.get(p.code) ?? { memberId: uid(), token: randomB64(32) }
  attempts.set(p.code, cred)
  const r = await api.redeem({ inviteId: k.inviteId, auth: k.auth, ...cred })
  if (await db.shares.get(r.bookId)) throw new Error('你已經在這本帳本裡了')
  const key = await decrypt(k.wrap, r.keyCt, inviteAad(k.inviteId))
  return start({ bookId: r.bookId, ...cred, key, role: 'member', cursor: 0 }, db, api, myName)
}

export const codeKind = (input: string) => parseCode(input)?.kind
export const recoveryOf = (s: Share) => recoveryCode(s)

/** 離開或停止共用：先把沒送出的變更送完，再把帳本留作自己的副本 */
export async function leaveShared(bookId: string, { db = defaultDb, api = makeApi() }: Opts = {}) {
  const share = (await db.shares.get(bookId))!
  const r = await syncBook(bookId, { db, api })
  if (r === 'detached') return
  if (r === 'error') throw new Error((await db.shares.get(bookId))?.error)
  if (await db.conflicts.where('bookId').equals(bookId).count()) throw new Error('還有兩個人都改過的紀錄，請先選好版本')
  await (share.role === 'owner' ? api.dissolve(share) : api.leave(share))
  await detach(bookId, db)
}

export async function removeMember(bookId: string, memberId: string, { db = defaultDb, api = makeApi() }: Opts = {}) {
  await api.remove((await db.shares.get(bookId))!, memberId)
  await db.members.update(memberId, { active: false })
}

/** 把個人帳本的一筆支出放到共用帳本；分享過的會更新原本那筆 */
export async function shareTx(txId: string, bookId: string, { db = defaultDb }: Pick<Opts, 'db'> = {}): Promise<'created' | 'updated'> {
  return db.transaction('rw', [db.transactions, db.accounts, db.categories, db.members, db.shares, db.books], async () => {
    const tx = (await db.transactions.get(txId))!
    const share = (await db.shares.get(bookId))!
    const book = (await db.books.get(bookId))!
    const from = await db.accounts.get(tx.accountId)
    if (tx.kind !== 'expense' || from?.currency !== book.currency) throw new Error('只能分享相同幣別的支出')
    const old = tx.sharedTo?.[bookId] ? await db.transactions.get(tx.sharedTo[bookId]) : undefined
    if (old) {
      // 對方可能已經調整過分類和拆帳，只更新金額、日期和備註
      await db.transactions.update(old.id, {
        amount: tx.amount,
        date: tx.date,
        time: tx.time,
        note: tx.note,
        split: old.split && resizeSplit(old.amount, tx.amount, old.split),
        updatedAt: Date.now(),
      })
      return 'updated'
    }
    const accounts = (await db.accounts.where('bookId').equals(bookId).sortBy('sortOrder')).filter((a) => !a.archived && a.currency === book.currency)
    const account = accounts.find((a) => !a.includeInNetWorth) ?? accounts[0]
    if (!account) throw new Error('共用帳本裡沒有可用的帳戶')
    const cat = tx.categoryId ? await db.categories.get(tx.categoryId) : undefined
    const cats = await db.categories.where('bookId').equals(bookId).toArray()
    const same = cats.find((c) => c.kind === 'expense' && c.name === cat?.name && !c.hidden)
    const parent = cat?.parentId ? await db.categories.get(cat.parentId) : undefined
    const members = (await db.members.where('bookId').equals(bookId).toArray()).filter((m) => m.active)
    // 只帶必要欄位：帳戶、原始幣別、發票號碼都不分享
    const copy: Transaction = makeTx({
      bookId,
      kind: 'expense',
      date: tx.date,
      time: tx.time,
      amount: tx.amount,
      accountId: account.id,
      categoryId: (same ?? cats.find((c) => c.kind === 'expense' && c.name === parent?.name && !c.hidden))?.id,
      note: tx.note,
      createdBy: share.memberId,
      split: members.length > 1 ? { payerId: share.memberId, shares: equalShares(tx.amount, members.map((m) => m.id), share.memberId) } : undefined,
    })
    await db.transactions.add(copy)
    await db.transactions.update(txId, { sharedTo: { ...tx.sharedTo, [bookId]: copy.id } })
    return 'created'
  })
}
