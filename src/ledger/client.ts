import { currency } from '../domain/money'

// 自架伺服器模式：連線設定只留在這台裝置，不進備份檔
export interface ServerConfig { url: string; token: string }
export interface LedgerAccount {
  id: string
  name: string
  kind: 'asset' | 'liability' | 'income' | 'expense' | 'equity'
  currency: string | null
  archived: boolean
  balances: Array<{ currency: string; amount: number }>
}
export interface Line { account_id: string; amount: number }
export interface LedgerEntry {
  seq: number
  id: string
  date: string
  currency: string
  note: string
  reverses: string | null
  reversed_by: string | null
  lines: Line[]
}
interface Pending { key: string; path: string; body: unknown }
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const CONFIG = 'tt.server.config'
const PENDING = 'tt.server.pending'

/** uncertain：不確定伺服器有沒有收到，要用同一把 key 重送 */
export class LedgerError extends Error {
  constructor(message: string, public uncertain = false) {
    super(message)
  }
}

export function normalizeUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new LedgerError('網址格式不正確')
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new LedgerError('網址必須是 https 開頭')
  return u.origin
}

/** 文字直接轉成最小單位整數，全程不經過浮點數 */
export function parseAmount(text: string, code: string): number | null {
  const d = currency(code).decimals
  const m = /^(\d{1,13})(?:\.(\d+))?$/.exec(text.replace(/,/g, '').trim())
  if (!m || (m[2]?.length ?? 0) > d) return null
  const n = Number(m[1] + (m[2] ?? '').padEnd(d, '0'))
  return n > 0 && n <= 1_000_000_000_000 ? n : null
}

/** 從 from 流到 to：借方為正、貸方為負 */
export const moveLines = (from: string, to: string, amount: number): Line[] => [
  { account_id: to, amount },
  { account_id: from, amount: -amount },
]

export function makeLedger(store: Store = localStorage, fetcher: typeof fetch = (...a) => fetch(...a)) {
  const read = <T>(k: string): T | null => {
    try {
      return JSON.parse(store.getItem(k) ?? 'null') as T | null
    } catch {
      return null
    }
  }

  async function call<T>(method: string, path: string, opts: { config?: ServerConfig; key?: string; body?: unknown } = {}): Promise<T> {
    const c = opts.config ?? read<ServerConfig>(CONFIG)
    if (!c) throw new LedgerError('還沒連接伺服器')
    let res: Response
    try {
      res = await fetcher(`${c.url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${c.token}`,
          ...(opts.key ? { 'idempotency-key': opts.key, 'content-type': 'application/json' } : {}),
        },
        body: opts.key ? JSON.stringify(opts.body ?? null) : undefined,
        signal: AbortSignal.timeout?.(20_000),
      })
    } catch {
      throw new LedgerError('連不上伺服器，請檢查網路或網址', true)
    }
    const data = await res.json().catch(() => null)
    if (res.ok && data !== null) return data as T
    const rejected = [400, 404, 409, 413, 422].includes(res.status)
    throw new LedgerError(data?.error ?? '伺服器暫時無法處理，請稍後再試', !rejected)
  }

  /** 重送上次不確定結果的那筆；伺服器靠 key 保證不會重複記 */
  async function flush(): Promise<boolean> {
    const p = read<Pending>(PENDING)
    if (!p) return false
    try {
      await call('POST', p.path, { key: p.key, body: p.body })
    } catch (e) {
      if (e instanceof LedgerError && !e.uncertain) store.removeItem(PENDING)
      throw e
    }
    store.removeItem(PENDING)
    return true
  }

  async function write(path: string, body: unknown) {
    if (read(PENDING)) throw new LedgerError('上一筆還沒送達，請先重送', true)
    store.setItem(PENDING, JSON.stringify({ key: crypto.randomUUID(), path, body } satisfies Pending))
    await flush()
  }

  return {
    config: () => read<ServerConfig>(CONFIG),
    hasPending: () => !!read(PENDING),
    async connect(url: string, token: string) {
      const config = { url: normalizeUrl(url), token: token.trim() }
      await call('GET', '/accounts', { config })
      store.setItem(CONFIG, JSON.stringify(config))
    },
    disconnect() {
      store.removeItem(CONFIG)
      store.removeItem(PENDING)
    },
    flush,
    accounts: () => call<LedgerAccount[]>('GET', '/accounts'),
    entries: (before?: number) => call<LedgerEntry[]>('GET', `/entries?limit=50${before ? `&before=${before}` : ''}`),
    addEntry: (e: { date: string; currency: string; note: string; lines: Line[] }) => write('/entries', e),
    addAccount: (a: { name: string; kind: string; currency: string | null; opening_balance: number; opening_date: string }) => write('/accounts', a),
    reverse: (id: string) => write(`/entries/${id}/reverse`, null),
  }
}
