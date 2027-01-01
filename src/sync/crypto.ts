// 帳本金鑰只在成員手機上；中繼站拿到的都是 AES-256-GCM 密文

const enc = new TextEncoder()
const dec = new TextDecoder()

export function toB64(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function fromB64(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
}
export const randomB64 = (bytes: number) => toB64(crypto.getRandomValues(new Uint8Array(bytes)))

const keys = new Map<string, Promise<CryptoKey>>()
function aesKey(key: string) {
  let k = keys.get(key)
  if (!k) keys.set(key, (k = crypto.subtle.importKey('raw', fromB64(key), 'AES-GCM', false, ['encrypt', 'decrypt'])))
  return k
}

/** aad 綁定帳本、資料 id 和版本，密文搬到別的地方或換成舊版都解不開 */
export async function encrypt(key: string, text: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, await aesKey(key), enc.encode(text))
  return `${toB64(iv)}.${toB64(new Uint8Array(ct))}`
}
export async function decrypt(key: string, ct: string, aad: string): Promise<string> {
  const [iv, data] = ct.split('.')
  const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv), additionalData: enc.encode(aad) }, await aesKey(key), fromB64(data))
  return dec.decode(out)
}

async function hkdf(secret: Uint8Array, info: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
  return toB64(new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode(info) }, k, 256)))
}

// ---- 邀請碼：12 bytes 編號 + 24 bytes 秘密。中繼站只看得到由秘密推導出的驗證碼，推不回金鑰
const INVITE = 'TTJ-'
export function newInviteCode() {
  return INVITE + randomB64(36)
}
export async function inviteKeys(code: string) {
  const raw = fromB64(code.slice(INVITE.length))
  const secret = raw.slice(12)
  return { inviteId: toB64(raw.slice(0, 12)), auth: await hkdf(secret, 'tuntun-invite-auth'), wrap: await hkdf(secret, 'tuntun-invite-key') }
}

// ---- 復原碼：帳本、成員、憑證、金鑰
const RECOVERY = 'TTR-'
const uuidBytes = (id: string) => Uint8Array.from(id.replace(/-/g, '').match(/../g)!, (h) => parseInt(h, 16))
const uuidOf = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
export interface Credentials {
  bookId: string
  memberId: string
  token: string
  key: string
}
export function recoveryCode(c: Credentials) {
  return RECOVERY + toB64(Uint8Array.from([...uuidBytes(c.bookId), ...uuidBytes(c.memberId), ...fromB64(c.token), ...fromB64(c.key)]))
}

export type ParsedCode = { kind: 'invite'; code: string } | { kind: 'recovery'; cred: Credentials }
/** 接受整個邀請連結、整段訊息或只有代碼 */
export function parseCode(input: string): ParsedCode | null {
  const inv = input.match(/TTJ-([\w-]{48})(?![\w-])/)
  if (inv) return { kind: 'invite', code: inv[0] }
  const rec = input.match(/TTR-([\w-]{128})(?![\w-])/)
  if (!rec) return null
  const b = fromB64(rec[1])
  return {
    kind: 'recovery',
    cred: { bookId: uuidOf(b.slice(0, 16)), memberId: uuidOf(b.slice(16, 32)), token: toB64(b.slice(32, 64)), key: toB64(b.slice(64, 96)) },
  }
}
