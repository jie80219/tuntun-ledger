import type { Credentials } from './crypto'

/** 沒設定中繼站網址時，共用功能整個不顯示、也不會連線 */
export const SYNC_URL: string = (import.meta.env?.VITE_SYNC_URL ?? '').replace(/\/$/, '')
export const syncAvailable = !!SYNC_URL

export interface RemoteItem {
  type: string
  id: string
  rev: number
  seq: number
  deleted: number
  ct: string
}
export interface RemoteMember {
  id: string
  role: 'owner' | 'member'
  status: 'active' | 'removed'
}
export interface PullResult {
  items: RemoteItem[]
  cursor: number
  more: boolean
  members: RemoteMember[]
  role: 'owner' | 'member'
}
export interface PushOp {
  type: string
  id: string
  baseRev: number
  deleted: boolean
  ct: string
}
export type PushResult = { ok: true; rev: number } | { ok: false; current: RemoteItem | null }

export class SyncError extends Error {
  constructor(
    public code: string,
    public status = 0,
  ) {
    super(code)
  }
}

const TEXT: Record<string, string> = {
  offline: '連不上網路，連上後會自動同步',
  busy: '今天的免費額度用完了，請明天再試',
  server_error: '同步服務暫時有問題，稍後會再試',
  invite_not_found: '邀請碼不對，請重新複製',
  invite_expired: '邀請已過期，請對方再傳一次',
  invite_used: '這個邀請已經用過了，請對方再傳一次',
  full: '這本帳本的人數已滿',
  book_full: '這本帳本的資料量已達上限',
  removed: '你已不在這本共用帳本裡',
  dissolved: '這本帳本已停止共用',
  unauthorized: '無法確認你的成員身分，請用復原碼重新加入',
}
export const errorText = (e: unknown) => (e instanceof SyncError && TEXT[e.code]) || TEXT.server_error

export type Api = ReturnType<typeof makeApi>

export function makeApi(base = SYNC_URL, fetcher: typeof fetch = (...a) => fetch(...a)) {
  async function call<T>(method: string, path: string, cred?: Pick<Credentials, 'memberId' | 'token'>, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await fetcher(`${base}/v1/${path}`, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(cred ? { authorization: `Bearer ${cred.memberId}.${cred.token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout?.(20_000),
      })
    } catch {
      throw new SyncError('offline')
    }
    const data = await res.json().catch(() => null)
    if (!res.ok || !data) throw new SyncError(res.status === 429 ? 'busy' : data?.error ?? 'server_error', res.status)
    return data as T
  }
  return {
    createBook: (c: Credentials) => call('POST', 'books', undefined, { id: c.bookId, memberId: c.memberId, token: c.token }),
    redeem: (b: { inviteId: string; auth: string; memberId: string; token: string }) => call<{ bookId: string; keyCt: string }>('POST', 'invites/redeem', undefined, b),
    invite: (c: Credentials, b: { inviteId: string; auth: string; keyCt: string }) => call<{ expiresAt: number }>('POST', `books/${c.bookId}/invites`, c, b),
    pull: (c: Credentials, after: number) => call<PullResult>('GET', `books/${c.bookId}/pull?after=${after}`, c),
    push: (c: Credentials, ops: PushOp[]) => call<{ results: PushResult[] }>('POST', `books/${c.bookId}/push`, c, { ops }),
    leave: (c: Credentials) => call('POST', `books/${c.bookId}/leave`, c, {}),
    remove: (c: Credentials, memberId: string) => call('DELETE', `books/${c.bookId}/members/${memberId}`, c),
    createInbox: (b: { id: string; token: string; code: string; pub: string }) => call('POST', 'inboxes', undefined, b),
    inboxPull: (b: { id: string; token: string }, after: number) => call<{ items: Array<{ seq: number; at: number; ct: string }>; more: boolean }>('GET', `inboxes/${b.id}/pull?after=${after}`, { memberId: b.id, token: b.token }),
    inboxAck: (b: { id: string; token: string }, upto: number) => call('POST', `inboxes/${b.id}/ack`, { memberId: b.id, token: b.token }, { upto }),
    inboxDelete: (b: { id: string; token: string }) => call('DELETE', `inboxes/${b.id}`, { memberId: b.id, token: b.token }),
    dissolve: (c: Credentials) => call('DELETE', `books/${c.bookId}`, c),
  }
}
