// 兩組路由共用的型別、檢查與錯誤

interface Stmt {
  bind(...v: unknown[]): Stmt
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}
export interface Database {
  prepare(sql: string): Stmt
  batch(s: Stmt[]): Promise<Array<{ meta: { changes: number } }>>
}
export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}
export const fail = (status: number, code: string): never => {
  throw new HttpError(status, code)
}

export const str = (v: unknown, re: RegExp): string => (typeof v === 'string' && re.test(v) ? v : fail(400, 'bad_request'))
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const SECRET = /^[\w-]{43}$/ // 256-bit base64url
export const INVITE_ID = /^[\w-]{16}$/
export const ENTITY_ID = /^[\w:.-]{1,80}$/

export async function sha256(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
