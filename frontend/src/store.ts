import { reactive } from 'vue'
import { ApiError, get, login as apiLogin, logout as apiLogout, onUnauthorized, post, type Account, type Category, type NewTxn } from './api'
import { LocalDb, makeQueue, type Queued } from './queue'

export const state = reactive({
  session: 'unknown' as 'unknown' | 'in' | 'out',
  simulator: false,
  online: true,
  syncing: false,
  accounts: [] as Account[],
  categories: [] as Category[],
  queue: [] as Queued[],
  lastSync: Number(localStorage.getItem('ta.lastSync')) || 0,
  /** 伺服器資料版本；頁面 watch 它來重新讀取 */
  revision: 0,
  toast: '',
})

const db = new LocalDb()
const queue = makeQueue(db, (body, key) => post('/transactions', body, key))
onUnauthorized.handler = () => (state.session = 'out')

let toastTimer = 0
export function notify(text: string) {
  state.toast = text
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (state.toast = ''), 2600)
}
export const message = (e: unknown) => (e instanceof ApiError ? e.message : '發生錯誤，請再試一次')
export const accountName = (id?: string | null) => state.accounts.find((a) => a.id === id)?.name ?? ''
export const categoryName = (id?: string | null) => state.categories.find((c) => c.id === id)?.name ?? ''
const setQueue = async () => (state.queue = await queue.list())

async function loadBasics() {
  const [a, c] = await Promise.all([get<Account[]>('/accounts'), get<Category[]>('/categories')])
  state.accounts = a
  state.categories = c
  // 快取只放名稱，不放餘額
  await db.cache.bulkPut([
    { id: 'accounts', value: a.map((x) => ({ id: x.id, name: x.name, type: x.type, ledger_minor: 0, snapshot: null })) },
    { id: 'categories', value: c },
  ])
}

/** 先送出待同步，再看伺服器有沒有新資料 */
let again = false
export async function sync(force = false): Promise<void> {
  if (state.session !== 'in') return
  if (state.syncing) {
    // 正在輪詢時又有寫入，結束後再讀一次，畫面才不會慢半拍
    again ||= force
    return
  }
  state.syncing = true
  try {
    const sent = await queue.flush()
    const { revision } = await get<{ revision: number }>('/sync/status')
    if (force || sent || revision !== state.revision) {
      await loadBasics()
      state.revision = revision
    }
    state.online = true
    state.lastSync = Date.now()
    localStorage.setItem('ta.lastSync', String(state.lastSync))
    if (sent) notify(`已同步 ${sent} 筆`)
  } catch (e) {
    if (e instanceof ApiError && e.status === 0) state.online = false
  } finally {
    await setQueue()
    state.syncing = false
  }
  if (again) {
    again = false
    await sync(true)
  }
}

/** 先存進裝置再送出，斷線或關掉 App 都不會遺失。回傳是否已送達 */
export async function addTransaction(body: NewTxn): Promise<boolean> {
  const key = await queue.add(body)
  await setQueue()
  await queue.flush().catch((e) => {
    if (e instanceof ApiError && e.status === 0) state.online = false
  })
  await setQueue()
  const left = state.queue.find((q) => q.key === key)
  if (left?.error) {
    await dropQueued(key)
    throw new ApiError(left.error, 422)
  }
  if (!left) await sync(true)
  return !left
}
export async function dropQueued(key: string) {
  await queue.remove(key)
  await setQueue()
}

export async function start() {
  await setQueue()
  try {
    const s = await get<{ simulator: boolean }>('/session')
    state.simulator = s.simulator
    state.session = 'in'
    await sync(true)
  } catch (e) {
    const offline = e instanceof ApiError && e.status !== 401
    const cached = await db.cache.bulkGet(['accounts', 'categories'])
    if (offline && cached[0] && cached[1]) {
      state.accounts = cached[0].value as Account[]
      state.categories = cached[1].value as Category[]
      state.online = false
      state.session = 'in'
    } else {
      state.session = 'out'
    }
  }
  // iOS 不會在背景執行，所以只在 App 開著時同步
  window.addEventListener('online', () => sync())
  window.addEventListener('offline', () => (state.online = false))
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && sync())
  setInterval(() => document.visibilityState === 'visible' && sync(), 10_000)
}
export async function login(secret: string) {
  await apiLogin(secret)
  state.simulator = (await get<{ simulator: boolean }>('/session')).simulator
  state.session = 'in'
  await sync(true)
}
export async function logout() {
  await apiLogout()
  await Promise.all([db.queue.clear(), db.cache.clear()])
  localStorage.removeItem('ta.lastSync')
  Object.assign(state, { session: 'out', accounts: [], categories: [], queue: [], revision: 0, lastSync: 0 })
}
