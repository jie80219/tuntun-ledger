export type Kind = 'opening' | 'card_purchase' | 'card_refund' | 'card_payment' | 'expense' | 'income' | 'transfer' | 'withdrawal' | 'reversal' | 'reclass'
export interface Account {
  id: string
  name: string
  type: 'bank' | 'cash' | 'card' | 'investment'
  ledger_minor: number
  snapshot: { balance_minor: number; as_of: string; diff_minor: number } | null
}
export interface Category { id: string; name: string; kind: 'expense' | 'income' }
export interface Txn {
  seq: number
  id: string
  kind: Kind
  status: 'pending' | 'posted' | 'cancelled' | 'merged'
  account_id: string
  counter_account_id: string | null
  category_id: string | null
  amount_minor: number
  fee_minor: number
  currency: string
  occurred_at: string
  tz: string
  trade_date: string
  posted_on: string | null
  merchant: string
  note: string
  related_id: string | null
  reversed_by: string | null
  sources: string[]
  reviews: number
}
export interface NewTxn {
  kind: string
  account_id: string
  counter_account_id?: string
  category_id?: string
  amount_minor: number
  fee_minor?: number
  currency: string
  occurred_at: string
  merchant?: string
  note?: string
  related_id?: string
}

/** status 為 0 代表連不上，不知道伺服器有沒有收到 */
export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
  /** 伺服器已明確拒絕，重送也不會成功 */
  get rejected() {
    return [400, 403, 404, 409, 413, 422].includes(this.status)
  }
}

// API 與前端同源；從目前網頁的位置推算，支援部署在子路徑
const BASE = `${location.pathname.replace(/[^/]*$/, '')}api/v1`
export const onUnauthorized = { handler: () => {} }

async function request<T>(method: string, path: string, body?: BodyInit, key?: string): Promise<T> {
  let res: Response
  try {
    res = await fetch(BASE + path, {
      method,
      body,
      credentials: 'same-origin',
      headers: { 'x-requested-with': 'tuntun', ...(key ? { 'idempotency-key': key } : {}) },
      signal: AbortSignal.timeout?.(60_000),
    })
  } catch {
    throw new ApiError('連不上伺服器，請確認網路', 0)
  }
  const data = await res.json().catch(() => null)
  if (res.ok && data !== null) return data as T
  if (res.status === 401 && path !== '/session') onUnauthorized.handler()
  throw new ApiError(data?.error ?? '伺服器暫時無法處理，請稍後再試', res.status)
}

export const get = <T>(path: string) => request<T>('GET', path)
export const post = <T = unknown>(path: string, body: unknown = {}, key = crypto.randomUUID() as string) => request<T>('POST', path, JSON.stringify(body), key)
export const upload = <T>(path: string, file: Blob) => request<T>('POST', path, file)
export const login = (secret: string) => request('POST', '/session', JSON.stringify({ secret }))
export const logout = () => request('DELETE', '/session')
export const exportUrl = `${BASE}/export.csv`
