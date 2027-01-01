// 共用帳本的中繼站（Cloudflare Worker + D1）。
// 只負責成員資格、版本比對和轉送密文，看不到任何帳目內容。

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
export interface Env {
  DB: Database
  ALLOWED_ORIGINS?: string
}

const MAX_OPS = 50
const PAGE = 200
const MAX_CT = 64_000
const MAX_BODY = 1_500_000
const MAX_MEMBERS = 10
const MAX_ENTITIES = 50_000
const NEW_BOOKS_PER_DAY = 200 // 免費額度的保護
const INVITE_TTL = 24 * 3600_000
const TYPES = ['book', 'account', 'category', 'tx', 'member', 'settle']

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}
const fail = (status: number, code: string): never => {
  throw new HttpError(status, code)
}

const str = (v: unknown, re: RegExp): string => (typeof v === 'string' && re.test(v) ? v : fail(400, 'bad_request'))
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SECRET = /^[\w-]{43}$/ // 256-bit base64url
const INVITE_ID = /^[\w-]{16}$/
const ENTITY_ID = /^[\w:.-]{1,80}$/

async function sha256(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

interface Member {
  id: string
  role: 'owner' | 'member'
}

async function auth(req: Request, db: Database, bookId: string): Promise<Member> {
  const [memberId, token] = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '').split('.')
  if (!memberId || !token) fail(401, 'unauthorized')
  const row = await db
    .prepare('SELECT m.id, m.role, m.status, m.token_hash, b.status AS book_status FROM members m JOIN books b ON b.id = m.book_id WHERE m.book_id = ? AND m.id = ?')
    .bind(bookId, memberId)
    .first<Member & { status: string; token_hash: string; book_status: string }>()
  if (!row || row.token_hash !== (await sha256(token))) return fail(401, 'unauthorized')
  // 這兩種是確定的結果，手機收到後會停止同步並把帳本留作自己的副本
  if (row.book_status !== 'active') fail(410, 'dissolved')
  if (row.status !== 'active') fail(403, 'removed')
  return { id: row.id, role: row.role }
}

async function createBook(db: Database, b: Record<string, unknown>, now: number) {
  const id = str(b.id, UUID)
  const memberId = str(b.memberId, UUID)
  const token = str(b.token, SECRET)
  const day = await db.prepare('SELECT COUNT(*) AS n FROM books WHERE created_at > ?').bind(now - 86_400_000).first<{ n: number }>()
  if ((day?.n ?? 0) >= NEW_BOOKS_PER_DAY) fail(429, 'busy')
  if (await db.prepare('SELECT 1 AS x FROM books WHERE id = ?').bind(id).first()) fail(409, 'exists')
  await db.batch([
    db.prepare('INSERT INTO books (id, created_at) VALUES (?, ?)').bind(id, now),
    db.prepare("INSERT INTO members (book_id, id, token_hash, role, joined_at) VALUES (?, ?, ?, 'owner', ?)").bind(id, memberId, await sha256(token), now),
  ])
  return { role: 'owner' }
}

async function redeem(db: Database, b: Record<string, unknown>, now: number) {
  const id = str(b.inviteId, INVITE_ID)
  const authKey = str(b.auth, SECRET)
  const memberId = str(b.memberId, UUID)
  const tokenHash = await sha256(str(b.token, SECRET))
  const inv = await db
    .prepare("SELECT i.* FROM invites i JOIN books b ON b.id = i.book_id WHERE i.id = ? AND b.status = 'active'")
    .bind(id)
    .first<{ book_id: string; auth_hash: string; key_ct: string; expires_at: number; used_by: string | null }>()
  if (!inv || inv.auth_hash !== (await sha256(authKey))) return fail(404, 'invite_not_found')
  if (inv.expires_at < now) fail(410, 'invite_expired')
  if (inv.used_by && inv.used_by !== memberId) fail(410, 'invite_used')
  if (!inv.used_by) {
    const n = await db.prepare("SELECT COUNT(*) AS n FROM members WHERE book_id = ? AND status = 'active'").bind(inv.book_id).first<{ n: number }>()
    if ((n?.n ?? 0) >= MAX_MEMBERS) fail(409, 'full')
    // 兩個人同時用同一個邀請時，只有搶到 used_by 的那位會建立成員
    await db.batch([
      db.prepare('UPDATE invites SET used_by = ? WHERE id = ? AND used_by IS NULL').bind(memberId, id),
      db
        .prepare(
          "INSERT OR IGNORE INTO members (book_id, id, token_hash, role, joined_at) SELECT book_id, used_by, ?, 'member', ? FROM invites WHERE id = ? AND used_by = ?",
        )
        .bind(tokenHash, now, id, memberId),
    ])
  }
  // 回應遺失時，同一支手機可以用同樣的憑證再領一次
  const me = await db.prepare('SELECT token_hash FROM members WHERE book_id = ? AND id = ?').bind(inv.book_id, memberId).first<{ token_hash: string }>()
  if (me?.token_hash !== tokenHash) fail(410, 'invite_used')
  return { bookId: inv.book_id, keyCt: inv.key_ct }
}

async function pull(db: Database, bookId: string, me: Member, after: number) {
  const { results } = await db
    .prepare('SELECT type, id, rev, seq, deleted, ct FROM entities WHERE book_id = ? AND seq > ? ORDER BY seq LIMIT ?')
    .bind(bookId, after, PAGE)
    .all<{ seq: number }>()
  const members = await db.prepare('SELECT id, role, status FROM members WHERE book_id = ? ORDER BY joined_at').bind(bookId).all()
  return {
    items: results,
    cursor: results.length ? results[results.length - 1].seq : after,
    more: results.length === PAGE,
    members: members.results,
    role: me.role,
  }
}

async function push(req: Request, db: Database, bookId: string, me: Member, body: Record<string, unknown>) {
  const ops = body.ops
  if (!Array.isArray(ops) || !ops.length || ops.length > MAX_OPS) return fail(400, 'bad_request')
  const clean = ops.map((o) => {
    const type = TYPES.includes(o?.type) ? (o.type as string) : fail(400, 'bad_request')
    const id = str(o.id, ENTITY_ID)
    const deleted = o.deleted ? 1 : 0
    const ct = deleted ? '' : str(o.ct, /^[\w-]+\.[\w-]+$/)
    if (ct.length > MAX_CT) fail(413, 'too_large')
    if (!Number.isInteger(o.baseRev) || o.baseRev < 0) fail(400, 'bad_request')
    // 名字只能自己改；帳本名稱不能刪
    if (type === 'member' && (id !== me.id || deleted)) fail(403, 'forbidden')
    if (type === 'book' && (id !== bookId || deleted)) fail(403, 'forbidden')
    return { type, id, deleted, ct, baseRev: o.baseRev as number }
  })
  const count = await db.prepare('SELECT COUNT(*) AS n FROM entities WHERE book_id = ?').bind(bookId).first<{ n: number }>()
  if ((count?.n ?? 0) + clean.length > MAX_ENTITIES) fail(413, 'book_full')

  // 驗證身分之後、寫入之前，帳本可能剛好被停止共用或成員被移除，所以每一句都再確認一次
  const ACTIVE = "EXISTS (SELECT 1 FROM books b JOIN members m ON m.book_id = b.id WHERE b.id = ? AND b.status = 'active' AND m.id = ? AND m.status = 'active')"
  const SEQ = '(SELECT head_seq FROM books WHERE id = ?)'
  const res = await db.batch([
    db.prepare(`UPDATE books SET head_seq = head_seq + ? WHERE id = ? AND ${ACTIVE}`).bind(clean.length, bookId, bookId, me.id),
    ...clean.map((o, i) =>
      o.baseRev === 0
        ? db
            .prepare(`INSERT OR IGNORE INTO entities (book_id, type, id, rev, seq, deleted, author_id, ct) SELECT ?, ?, ?, 1, ${SEQ} - ?, ?, ?, ? WHERE ${ACTIVE}`)
            .bind(bookId, o.type, o.id, bookId, clean.length - 1 - i, o.deleted, me.id, o.ct, bookId, me.id)
        : db
            .prepare(`UPDATE entities SET rev = rev + 1, seq = ${SEQ} - ?, deleted = ?, author_id = ?, ct = ? WHERE book_id = ? AND type = ? AND id = ? AND rev = ? AND ${ACTIVE}`)
            .bind(bookId, clean.length - 1 - i, o.deleted, me.id, o.ct, bookId, o.type, o.id, o.baseRev, bookId, me.id),
    ),
  ])
  if (!res[0].meta.changes) {
    await auth(req, db, bookId) // 回報是被移除還是已停止共用
    fail(409, 'retry')
  }
  // 版本對不上的不寫入，把目前的版本還給手機處理
  const results = await Promise.all(
    clean.map(async (o, i) => {
      if (res[i + 1].meta.changes) return { ok: true, rev: o.baseRev + 1 }
      const current = await db
        .prepare('SELECT type, id, rev, seq, deleted, ct FROM entities WHERE book_id = ? AND type = ? AND id = ?')
        .bind(bookId, o.type, o.id)
        .first()
      return { ok: false, current }
    }),
  )
  return { results }
}

async function route(req: Request, env: Env, now: number): Promise<unknown> {
  const db = env.DB
  const url = new URL(req.url)
  const path = url.pathname.split('/').filter(Boolean)
  if (path[0] !== 'v1') fail(404, 'not_found')
  let body: Record<string, unknown> = {}
  if (req.method === 'POST') {
    const text = await req.text()
    if (text.length > MAX_BODY) fail(413, 'too_large')
    try {
      body = JSON.parse(text || '{}')
    } catch {
      fail(400, 'bad_request')
    }
    if (!body || typeof body !== 'object') fail(400, 'bad_request')
  }

  const at = `${req.method} ${path.slice(1).map((p, i) => (i % 2 ? ':id' : p)).join('/')}`
  if (at === 'POST books') return createBook(db, body, now)
  if (req.method === 'POST' && path[1] === 'invites' && path[2] === 'redeem') return redeem(db, body, now)
  if (path[1] !== 'books' || !path[2]) fail(404, 'not_found')

  const bookId = str(path[2], UUID)
  const me = await auth(req, db, bookId)
  const owner = () => me.role === 'owner' || fail(403, 'forbidden')
  switch (at) {
    case 'GET books/:id/pull':
      return pull(db, bookId, me, Math.max(0, Number(url.searchParams.get('after')) || 0))
    case 'POST books/:id/push':
      return push(req, db, bookId, me, body)
    case 'POST books/:id/invites': {
      owner()
      const id = str(body.inviteId, INVITE_ID)
      const expiresAt = now + INVITE_TTL
      await db.batch([
        db.prepare('DELETE FROM invites WHERE book_id = ?').bind(bookId), // 新的邀請會讓舊的失效
        db
          .prepare('INSERT INTO invites (id, book_id, auth_hash, key_ct, expires_at) VALUES (?, ?, ?, ?, ?)')
          .bind(id, bookId, await sha256(str(body.auth, SECRET)), str(body.keyCt, /^[\w-]+\.[\w-]{1,200}$/), expiresAt),
      ])
      return { expiresAt }
    }
    case 'POST books/:id/leave':
      if (me.role === 'owner') fail(403, 'owner_cannot_leave')
      await db.prepare("UPDATE members SET status = 'removed' WHERE book_id = ? AND id = ?").bind(bookId, me.id).run()
      return {}
    case 'DELETE books/:id/members/:id': {
      owner()
      const id = str(path[4], UUID)
      if (id === me.id) fail(403, 'forbidden')
      await db.batch([
        db.prepare("UPDATE members SET status = 'removed' WHERE book_id = ? AND id = ?").bind(bookId, id),
        db.prepare('DELETE FROM invites WHERE book_id = ?').bind(bookId),
      ])
      return {}
    }
    case 'DELETE books/:id':
      owner()
      await db.batch([
        db.prepare("UPDATE books SET status = 'dissolved' WHERE id = ?").bind(bookId),
        db.prepare('DELETE FROM entities WHERE book_id = ?').bind(bookId),
        db.prepare('DELETE FROM invites WHERE book_id = ?').bind(bookId),
      ])
      return {}
  }
  return fail(404, 'not_found')
}

export async function handle(req: Request, env: Env, now = Date.now()): Promise<Response> {
  const origin = req.headers.get('origin') ?? ''
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim())
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store', vary: 'Origin' }
  if (allowed.includes(origin)) {
    headers['access-control-allow-origin'] = origin
    headers['access-control-allow-headers'] = 'authorization, content-type'
    headers['access-control-allow-methods'] = 'GET, POST, DELETE'
    headers['access-control-max-age'] = '86400'
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  try {
    return new Response(JSON.stringify(await route(req, env, now)), { headers })
  } catch (e) {
    const known = e instanceof HttpError
    if (!known) console.error('[sync]', (e as Error).message)
    return new Response(JSON.stringify({ error: known ? e.code : 'server_error' }), { status: known ? e.status : 500, headers })
  }
}

export default { fetch: (req: Request, env: Env) => handle(req, env) }
