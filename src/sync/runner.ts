import { liveQuery } from 'dexie'
import { db } from '../db/schema'
import { pullInbox } from '../io/inbox'
import { useUi } from '../stores/ui'
import { SYNCED, syncBook } from './engine'
import { syncAvailable } from './api'

const POLL = 20_000
let running: Promise<void> | null = null
let again = false

async function run() {
  const ui = useUi()
  await pullInbox(ui).catch((e) => console.error('[inbox]', e))
  for (const s of await db.shares.toArray()) {
    const name = (await db.books.get(s.bookId))?.name
    if ((await syncBook(s.bookId)) === 'detached') ui.notify(`「${name}」已停止共用，帳目留在這支手機`)
  }
}

/** 同時只跑一個；跑的時候又有變更就再跑一次。多分頁用 Web Locks 互斥 */
export function syncNow(): Promise<void> {
  if (!syncAvailable) return Promise.resolve()
  if (running) {
    again = true
    return running
  }
  const locked = () => (navigator.locks ? navigator.locks.request('tuntun-sync', run) : run())
  running = (async () => {
    do {
      again = false
      await locked()
    } while (again)
  })()
    .catch((e) => console.error('[sync]', e))
    .finally(() => (running = null)) as Promise<void>
  return running
}

/** 開 App、回到前景、恢復網路、帳目有變動，以及畫面開著時定期同步 */
export function startSync() {
  if (!syncAvailable) return
  syncNow()
  let timer: ReturnType<typeof setTimeout> | undefined
  // 沒有共用帳本時只看一張空表，不會連線
  liveQuery(async () => {
    const ids = (await db.shares.toCollection().primaryKeys()) as string[]
    let n = 0
    for (const t of Object.values(SYNCED)) if (ids.length) n += (await db.table(t).where(t === 'books' ? 'id' : 'bookId').anyOf(ids).toArray()).length
    return { ids: ids.length, n }
  }).subscribe({
    next: ({ ids }) => {
      clearTimeout(timer)
      if (ids) timer = setTimeout(syncNow, 1200)
    },
    error: (e) => console.error('[sync]', e),
  })
  addEventListener('online', () => syncNow())
  setInterval(() => document.visibilityState === 'visible' && navigator.onLine && syncNow(), POLL)
}
