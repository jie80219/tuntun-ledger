import { db as defaultDb, scopeInvoiceKey, TABLES, type LedgerDB, type TableName } from '../db/schema'

export const BACKUP_APP = 'tuntun-ledger'
/** 改名前匯出的備份也要能還原 */
const LEGACY_BACKUP_APPS = ['canned-ledger']
export const SCHEMA_VERSION = 1

/** 第一版就有的核心表；assets、goals 是後來加的，舊備份沒有也要能還原 */
const CORE_TABLES: TableName[] = ['books', 'accounts', 'categories', 'transactions']

export interface Backup {
  app: string
  schemaVersion: number
  exportedAt: string
  tables: Partial<Record<TableName, unknown[]>>
}

/** 屬於哪本帳本；fxRates、meta、assets 不分帳本 */
const bookOf = (t: TableName, row: Record<string, any>): string | undefined => (t === 'books' ? row.id : row.bookId)

/** 收件匣的私鑰只屬於這支手機：不放進備份，還原時也不能弄丟，否則捷徑會送不到 */
const isLocal = (t: TableName, row: Record<string, any>) => t === 'meta' && (row.key === 'inbox' || row.key === 'autoLog')

/** 共用帳本不在備份裡：還原舊檔會把大家的帳蓋掉，換手機請用復原碼 */
export async function exportBackup(d: LedgerDB = defaultDb): Promise<Backup> {
  const tables: Backup['tables'] = {}
  await d.transaction('r', [...TABLES.map((t) => d.table(t)), d.shares], async () => {
    const shared = new Set((await d.shares.toArray()).map((s) => s.bookId))
    for (const t of TABLES) tables[t] = (await d.table(t).toArray()).filter((r) => !shared.has(bookOf(t, r) ?? '') && !isLocal(t, r))
  })
  return { app: BACKUP_APP, schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), tables }
}

export function validateBackup(data: unknown): Backup {
  const b = data as Backup
  if (!b || (b.app !== BACKUP_APP && !LEGACY_BACKUP_APPS.includes(b.app)) || !b.tables || typeof b.tables !== 'object') throw new Error('不是囤囤帳的備份檔')
  if (b.schemaVersion > SCHEMA_VERSION) throw new Error('備份檔版本比目前 App 新，請先更新 App')
  return b
}

/**
 * overwrite：清空後還原。
 * merge：以 id 比對，updatedAt 較新的勝出（沒有 updatedAt 的資料表直接覆寫）。
 */
export async function importBackup(
  data: unknown,
  mode: 'overwrite' | 'merge',
  d: LedgerDB = defaultDb,
): Promise<{ written: number }> {
  const b = validateBackup(data)
  // 覆蓋會先清空資料，檔案不完整就不能動手
  if (mode === 'overwrite') {
    const lost = CORE_TABLES.filter((t) => !Array.isArray(b.tables[t]))
    if (lost.length) throw new Error(`備份檔不完整（缺少 ${lost.join('、')}），沒有更動任何資料`)
  }
  let written = 0
  await d.transaction('rw', [...TABLES.map((t) => d.table(t)), d.shares], async () => {
    const shared = new Set((await d.shares.toArray()).map((s) => s.bookId))
    for (const t of TABLES) {
      // 備份檔不能動到正在共用的帳本
      const rows = ((b.tables[t] ?? []) as Array<Record<string, any>>).filter((r) => !shared.has(bookOf(t, r) ?? '') && !isLocal(t, r))
      if (t === 'transactions') rows.forEach((r) => scopeInvoiceKey(r as never))
      const table = d.table(t)
      if (mode === 'overwrite') {
        const keep = (await table.toArray()).filter((r) => shared.has(bookOf(t, r) ?? '') || isLocal(t, r))
        await table.clear()
        await table.bulkAdd(keep)
        await table.bulkAdd(rows)
        written += rows.length
        continue
      }
      const toPut: typeof rows = []
      for (const row of rows) {
        if (row.id === undefined || row.updatedAt === undefined) {
          toPut.push(row)
          continue
        }
        const cur = await table.get(row.id)
        if (!cur || (cur.updatedAt ?? 0) < row.updatedAt) toPut.push(row)
      }
      if (t === 'transactions') {
        // 自動交易的 autoKey 是唯一鍵：本機已有同 key 的不同 id 交易時，保留本機那筆
        for (let i = toPut.length - 1; i >= 0; i--) {
          const k = toPut[i].autoKey
          if (!k) continue
          const dup = await table.where('autoKey').equals(k).first()
          if (dup && dup.id !== toPut[i].id) toPut.splice(i, 1)
        }
      }
      await table.bulkPut(toPut)
      written += toPut.length
    }
  })
  return { written }
}

export function downloadFile(name: string, content: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
