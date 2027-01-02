import Dexie, { type Table } from 'dexie'
import { ApiError, type NewTxn } from './api'

export interface Queued { key: string; body: NewTxn; createdAt: number; error: string }

/** 裝置上只留兩樣：還沒送達的交易，以及離線記帳需要的帳戶與分類名稱 */
export class LocalDb extends Dexie {
  queue!: Table<Queued, string>
  cache!: Table<{ id: string; value: unknown }, string>
  constructor(name = 'tuntun-auto') {
    super(name)
    this.version(1).stores({ queue: 'key, createdAt', cache: 'id' })
  }
}

export function makeQueue(db: LocalDb, send: (body: NewTxn, key: string) => Promise<unknown>) {
  let running: Promise<number> | null = null

  /** 依序送出；同一筆永遠用同一把鍵，伺服器不會重複入帳。回傳送達筆數 */
  async function drain(): Promise<number> {
    let sent = 0
    for (const item of await db.queue.orderBy('createdAt').toArray()) {
      if (item.error) continue
      try {
        await send(item.body, item.key)
      } catch (e) {
        if (!(e instanceof ApiError && e.rejected)) throw e
        // 被拒絕的留著給使用者看原因，不擋住後面的
        await db.queue.update(item.key, { error: e.message })
        continue
      }
      await db.queue.delete(item.key)
      sent++
    }
    return sent
  }
  return {
    async add(body: NewTxn) {
      const key = crypto.randomUUID()
      await db.queue.add({ key, body, createdAt: Date.now(), error: '' })
      return key
    },
    async flush() {
      // 送出途中又加入的，等這輪結束再送一輪
      while (running) await running.catch(() => {})
      running = drain().finally(() => (running = null))
      return running
    },
    list: () => db.queue.orderBy('createdAt').toArray(),
    remove: (key: string) => db.queue.delete(key),
  }
}
