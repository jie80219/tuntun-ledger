import { db as defaultDb, type LedgerDB } from '../db/schema'
import type { Conflict, Share, SyncRow, Transaction } from '../db/types'
import { decrypt, encrypt } from './crypto'
import { errorText, makeApi, SyncError, type Api, type PushOp, type RemoteItem } from './api'

/** 中繼站的資料類型 → 本機資料表 */
export const SYNCED = { book: 'books', account: 'accounts', category: 'categories', tx: 'transactions', member: 'members', settle: 'settlements' } as const
type SyncType = keyof typeof SYNCED
type Row = Record<string, unknown> & { id: string }

const PUSH_SIZE = 50
/** 每支手機自己決定的欄位，不同步 */
const LOCAL_ONLY: Record<SyncType, string[]> = {
  book: ['updatedAt', 'sortOrder', 'archived'],
  account: ['updatedAt', 'bookId'],
  category: ['updatedAt', 'bookId'],
  tx: ['updatedAt', 'bookId'],
  member: ['updatedAt', 'bookId', 'role', 'active'],
  settle: ['updatedAt', 'bookId'],
}

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable)
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, stable(x)]),
    )
  return v
}
/** 同一份內容一定得到同一個字串，用來和上次同步的內容比對 */
export function canon(type: SyncType, row: Row): string {
  const o = { ...row }
  for (const k of LOCAL_ONLY[type]) delete o[k]
  return JSON.stringify(stable(o))
}

const aad = (bookId: string, type: string, id: string, rev: number) => `tuntun1|${bookId}|${type}|${id}|${rev}`
const tablesOf = (d: LedgerDB) => [...Object.values(SYNCED).map((t) => d.table(t)), d.shares, d.syncRows, d.conflicts]

interface Change {
  type: SyncType
  id: string
  baseRev: number
  content: string | null
}

/**
 * 找出還沒同步的變更：直接拿現在的內容和上次同步的內容比對。
 * 不管從哪個畫面、排程或復原寫入，也不管手機時間準不準，都不會漏。
 */
export async function localChanges(d: LedgerDB, share: Share): Promise<Change[]> {
  const { bookId, memberId } = share
  const synced = new Map((await d.syncRows.where('bookId').equals(bookId).toArray()).map((r) => [`${r.type}:${r.id}`, r]))
  const out: Change[] = []
  for (const [type, table] of Object.entries(SYNCED) as Array<[SyncType, string]>) {
    const rows: Row[] = type === 'book' ? [await d.books.get(bookId)].filter(Boolean) as unknown as Row[] : await d.table(table).where('bookId').equals(bookId).toArray()
    for (const row of rows) {
      const s = synced.get(`${type}:${row.id}`)
      synced.delete(`${type}:${row.id}`)
      if (type === 'member' && row.id !== memberId) continue
      const content = canon(type, row)
      if (content !== (s?.base ?? null)) out.push({ type, id: row.id, baseRev: s?.rev ?? 0, content })
    }
  }
  // 同步過、現在不見了 → 刪除
  for (const s of synced.values()) if ((s.base !== null || s.sent != null) && s.type !== 'book' && s.type !== 'member') out.push({ type: s.type as SyncType, id: s.id, baseRev: s.rev, content: null })
  return out
}

async function applyOne(d: LedgerDB, share: Share, item: RemoteItem, content: string | null) {
  const type = item.type as SyncType
  const { bookId } = share
  const table = d.table(SYNCED[type])
  const key = [bookId, type, item.id] as [string, string, string]
  const prev = await d.syncRows.get(key)
  if (prev && prev.rev >= item.rev) return
  if (prev?.sent !== undefined && prev.sent === content) {
    // 是我上次送出、但沒收到回應的那一版：之後在手機上的修改或刪除都還算數
    await d.syncRows.put({ bookId, type, id: item.id, rev: item.rev, base: content })
    return
  }
  const found = (await table.get(item.id)) as Row | undefined
  // 別本帳本剛好有同樣 id 的資料：不能被共用帳本改掉
  if (found && type !== 'book' && found.bookId !== bookId) return
  const local = found ? canon(type, found) : null
  if (type === 'tx' && local !== null && local !== (prev?.base ?? null) && local !== content) {
    // 兩邊都改過：先套用對方的版本，自己的留著讓使用者選
    await d.conflicts.put({ id: item.id, bookId, mine: found as unknown as Transaction, at: Date.now() })
  }
  await d.syncRows.put({ bookId, type, id: item.id, rev: item.rev, base: content })
  if (content === null) {
    await table.delete(item.id)
    return
  }
  const row: Row = { ...JSON.parse(content), id: item.id, updatedAt: Date.now() }
  if (type === 'book') {
    await table.put({ ...row, sortOrder: found?.sortOrder ?? (await d.books.count()) })
    return
  }
  row.bookId = bookId
  if (type === 'member') {
    row.role = found?.role ?? 'member'
    row.active = found?.active ?? true
  }
  if (type === 'tx' && row.autoKey) {
    // 兩支手機各自產生同一筆自動交易：固定留 id 較小的，兩邊會得到一樣的結果
    const dup = await d.transactions.where('autoKey').equals(row.autoKey as string).first()
    if (dup && dup.id !== item.id) {
      if (dup.bookId !== bookId) {
        // 同一張發票也在自己的帳本裡：兩筆都留，只是這支手機上不帶唯一鍵
        delete row.autoKey
        await d.syncRows.update(key, { base: canon(type, row) })
      } else if (dup.id < item.id) return
      else await d.transactions.delete(dup.id)
    }
  }
  await table.put(row)
}

/** 回傳第一筆解不開的序號；下次會從那裡重新抓，不會從此漏掉 */
async function applyItems(d: LedgerDB, share: Share, items: RemoteItem[], after?: (badSeq: number) => Promise<void>): Promise<number> {
  // 解密要在 IndexedDB transaction 外面做完
  const ready: Array<[RemoteItem, string | null]> = []
  let badSeq = Infinity
  for (const it of items) {
    if (!(it.type in SYNCED)) continue
    if (it.deleted) {
      ready.push([it, null])
      continue
    }
    try {
      const text = await decrypt(share.key, it.ct, aad(share.bookId, it.type, it.id, it.rev))
      if (JSON.parse(text).id !== it.id) throw new Error('id mismatch')
      ready.push([it, text])
    } catch {
      badSeq = Math.min(badSeq, it.seq)
    }
  }
  await d.transaction('rw', tablesOf(d), async () => {
    for (const [it, text] of ready) await applyOne(d, share, it, text)
    await after?.(badSeq)
  })
  return badSeq
}

async function pullAll(d: LedgerDB, api: Api, share: Share) {
  let bad = Infinity
  for (let after = share.cursor; ; ) {
    const r = await api.pull(share, after)
    await applyItems(d, share, r.items, async (badSeq) => {
      bad = Math.min(bad, badSeq)
      for (const m of r.members) {
        const cur = await d.members.get(m.id)
        const active = m.status === 'active'
        if (!cur || cur.role !== m.role || cur.active !== active)
          await d.members.put({ id: m.id, bookId: share.bookId, name: cur?.name ?? '新成員', updatedAt: cur?.updatedAt ?? Date.now(), role: m.role, active })
      }
      await d.shares.update(share.bookId, { cursor: Math.min(r.cursor, bad - 1), role: r.role })
    })
    after = r.cursor
    if (!r.more) return bad === Infinity
  }
}

async function pushAll(d: LedgerDB, api: Api, share: Share): Promise<boolean> {
  // 排程、複製等地方新增的交易沒有記錄人，在上傳前補上
  await d.transactions
    .where('bookId').equals(share.bookId)
    .filter((t) => !t.createdBy)
    .modify({ createdBy: share.memberId })
  const changes = await localChanges(d, share)
  let conflicted = false
  for (let i = 0; i < changes.length; i += PUSH_SIZE) {
    const part = changes.slice(i, i + PUSH_SIZE)
    const ops: PushOp[] = await Promise.all(
      part.map(async (c) => ({
        type: c.type,
        id: c.id,
        baseRev: c.baseRev,
        deleted: c.content === null,
        ct: c.content === null ? '' : await encrypt(share.key, c.content, aad(share.bookId, c.type, c.id, c.baseRev + 1)),
      })),
    )
    // 先記下送了什麼：萬一送達了卻沒收到回應，之後才分得出那是自己的版本
    await d.transaction('rw', d.syncRows, async () => {
      for (const c of part) {
        const key = { bookId: share.bookId, type: c.type, id: c.id }
        const cur = await d.syncRows.get([key.bookId, key.type, key.id])
        await d.syncRows.put({ ...(cur ?? { ...key, rev: 0, base: null }), sent: c.content })
      }
    })
    const { results } = await api.push(share, ops)
    const stale: RemoteItem[] = []
    await d.transaction('rw', d.syncRows, async () => {
      for (const [k, r] of results.entries()) {
        const c = part[k]
        if (r.ok) await d.syncRows.put({ bookId: share.bookId, type: c.type, id: c.id, rev: r.rev, base: c.content })
        else if (r.current) stale.push(r.current)
      }
    })
    if (stale.length) {
      conflicted = true
      await applyItems(d, share, stale)
    }
  }
  return conflicted
}

/** 停止同步：帳目和還沒選的衝突版本都留在手機上，變成自己的一般帳本 */
export async function detach(bookId: string, d: LedgerDB = defaultDb) {
  await d.transaction('rw', d.shares, d.syncRows, async () => {
    await d.shares.delete(bookId)
    await d.syncRows.where('bookId').equals(bookId).delete()
  })
}

export type SyncOutcome = 'ok' | 'error' | 'detached' | 'none'

export async function syncBook(bookId: string, opts: { db?: LedgerDB; api?: Api } = {}): Promise<SyncOutcome> {
  const d = opts.db ?? defaultDb
  const api = opts.api ?? makeApi()
  const share = await d.shares.get(bookId)
  if (!share) return 'none'
  try {
    const complete = await pullAll(d, api, share)
    // 有衝突時已套用對方版本，再送一次剩下的變更
    for (let i = 0; i < 3 && (await pushAll(d, api, share)); i++);
    await d.shares.update(bookId, { lastSyncAt: Date.now(), error: complete ? undefined : '有資料暫時讀不到，會再重試' })
    return 'ok'
  } catch (e) {
    // 只有中繼站明確說「已移除／已解散」才停止共用，其他錯誤都保留等下次重試
    if (e instanceof SyncError && ((e.status === 403 && e.code === 'removed') || (e.status === 410 && e.code === 'dissolved'))) {
      await detach(bookId, d)
      return 'detached'
    }
    if (!(e instanceof SyncError)) console.error('[sync]', e)
    await d.shares.update(bookId, { error: errorText(e) })
    return 'error'
  }
}

/** 衝突時選擇保留自己的版本 */
export async function keepMine(c: Conflict, d: LedgerDB = defaultDb) {
  await d.transaction('rw', d.transactions, d.conflicts, async () => {
    await d.transactions.put({ ...c.mine, updatedAt: Date.now() })
    await d.conflicts.delete(c.id)
  })
}
export const keepTheirs = (c: Conflict, d: LedgerDB = defaultDb) => d.conflicts.delete(c.id)

export type { SyncRow }
