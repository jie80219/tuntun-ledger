// 通知收件匣：捷徑只能投遞，只有手機能取件。
// 明文只在處理請求的當下經過記憶體，存下來的內容要用手機上的私鑰才解得開。
import { fail, sha256, SECRET, str, UUID, type Database } from './common'

const MAX_TEXT = 2000
const MAX_PENDING = 300
const KEEP = 30 * 86_400_000
const PAGE = 100
const NEW_PER_DAY = 200 // 免費額度的保護
const PUB = /^[\w-]{87}$/ // P-256 未壓縮公鑰，65 bytes

const enc = new TextEncoder()
const b64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

/** 每則用一次性金鑰加密：ECDH P-256 → HKDF → AES-256-GCM */
async function seal(pub: string, text: string, aad: string): Promise<string> {
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const to = await crypto.subtle.importKey('raw', unb64(pub), curve, false, [])
  const eph = (await crypto.subtle.generateKey(curve, true, ['deriveBits'])) as CryptoKeyPair
  const epk = new Uint8Array((await crypto.subtle.exportKey('raw', eph.publicKey)) as ArrayBuffer)
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: to }, eph.privateKey, 256)
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: epk, info: enc.encode('tuntun-note') }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  return `${b64(epk)}.${b64(iv)}.${b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(text)))}`
}

export async function createInbox(db: Database, b: Record<string, unknown>, now: number) {
  const id = str(b.id, UUID)
  const pub = str(b.pub, PUB)
  const token = await sha256(str(b.token, SECRET))
  const code = await sha256(str(b.code, SECRET))
  await crypto.subtle.importKey('raw', unb64(pub), { name: 'ECDH', namedCurve: 'P-256' }, false, []).catch(() => fail(400, 'bad_request'))
  const day = await db.prepare('SELECT COUNT(*) AS n FROM inboxes WHERE created_at > ?').bind(now - 86_400_000).first<{ n: number }>()
  if ((day?.n ?? 0) >= NEW_PER_DAY) fail(429, 'busy')
  const r = await db.prepare('INSERT OR IGNORE INTO inboxes (id, token_hash, code_hash, pub, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, token, code, pub, now).run()
  if (!r.meta.changes) {
    // 回應遺失後重送同一組，視為成功
    const same = await db.prepare('SELECT 1 AS x FROM inboxes WHERE id = ? AND token_hash = ? AND code_hash = ?').bind(id, token, code).first()
    if (!same) fail(409, 'exists')
  }
  return {}
}

/** 捷徑投遞。message 有內容時，捷徑才會跳通知 */
export async function notify(db: Database, b: Record<string, unknown>, now: number) {
  const code = typeof b.code === 'string' ? b.code.match(/TTN-([\w-]{43})(?![\w-])/)?.[1] : undefined
  if (!code) return fail(400, 'bad_code')
  const box = await db.prepare('SELECT id, pub FROM inboxes WHERE code_hash = ?').bind(await sha256(code)).first<{ id: string; pub: string }>()
  if (!box) return fail(404, 'bad_code')
  const text = typeof b.text === 'string' ? b.text.trim().slice(0, MAX_TEXT) : ''
  if (!text) return fail(400, 'empty')
  const test = typeof b.test === 'string' && b.test.trim() !== ''
  const ct = await seal(box.pub, JSON.stringify({ text, test }), box.id)
  const [, added] = await db.batch([
    db.prepare('DELETE FROM notes WHERE at < ?').bind(now - KEEP),
    db
      .prepare('INSERT INTO notes (inbox_id, at, ct) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM notes WHERE inbox_id = ?) < ?')
      .bind(box.id, now, ct, box.id, MAX_PENDING),
  ])
  if (!added.meta.changes) fail(413, 'inbox_full')
  return test ? { message: '連線成功，囤囤帳收到了' } : {}
}

export const NOTIFY_TEXT: Record<string, string> = {
  bad_code: '連線碼不對，請到囤囤帳「通知自動記帳」重新複製',
  inbox_full: '太多通知還沒處理，請打開囤囤帳',
  empty: '沒有收到通知文字',
}

export async function inboxRoute(req: Request, db: Database, path: string[], body: Record<string, unknown>, url: URL) {
  const id = str(path[2], UUID)
  const [who, token] = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '').split('.')
  if (who !== id || !token) fail(401, 'unauthorized')
  const row = await db.prepare('SELECT token_hash FROM inboxes WHERE id = ?').bind(id).first<{ token_hash: string }>()
  if (!row || row.token_hash !== (await sha256(token))) fail(401, 'unauthorized')
  switch (`${req.method} ${path.slice(3).join('/')}`) {
    case 'GET pull': {
      const after = Math.max(0, Number(url.searchParams.get('after')) || 0)
      const { results } = await db.prepare('SELECT seq, at, ct FROM notes WHERE inbox_id = ? AND seq > ? ORDER BY seq LIMIT ?').bind(id, after, PAGE).all()
      return { items: results, more: results.length === PAGE }
    }
    case 'POST ack':
      if (!Number.isInteger(body.upto)) fail(400, 'bad_request')
      await db.prepare('DELETE FROM notes WHERE inbox_id = ? AND seq <= ?').bind(id, body.upto).run()
      return {}
    case 'DELETE ':
      await db.batch([db.prepare('DELETE FROM notes WHERE inbox_id = ?').bind(id), db.prepare('DELETE FROM inboxes WHERE id = ?').bind(id)])
      return {}
  }
  return fail(404, 'not_found')
}
