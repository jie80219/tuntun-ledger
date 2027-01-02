import { db, getMeta, setMeta, uid } from '../db/schema'
import { plain } from '../db/factory'
import { fromB64, randomB64, toB64 } from '../sync/crypto'
import { errorText, makeApi, SyncError, type Api } from '../sync/api'
import type { useUi } from '../stores/ui'
import { autoBook } from './autoBook'
import { addLog, importAll } from './notifyImport'

/** 通知收件匣：捷徑在背景投遞，App 打開時取回來記帳。私鑰只在這支手機 */
export interface Inbox {
  id: string
  token: string
  /** 貼進捷徑的連線碼，只能投遞、不能讀取 */
  code: string
  priv: JsonWebKey
  cursor: number
  lastAt?: number
  testedAt?: number
  error?: string
}
const KEY = 'inbox'
const CODE = 'TTN-'
const CURVE = { name: 'ECDH', namedCurve: 'P-256' }
const api = makeApi()
const enc = new TextEncoder()

export const getInbox = () => getMeta<Inbox | null>(KEY, null)
/** 只更新同一個收件匣；處理到一半被重設時不能把舊的寫回來 */
const patch = (id: string, p: Partial<Inbox>) =>
  db.transaction('rw', db.meta, async () => {
    const cur = await getInbox()
    if (cur?.id === id) await setMeta(KEY, { ...cur, ...p })
  })

export async function connectInbox(remote: Api = api): Promise<Inbox> {
  const cur = await getInbox()
  if (cur && !cur.error) return cur
  const pair = (await crypto.subtle.generateKey(CURVE, true, ['deriveBits'])) as CryptoKeyPair
  const box: Inbox = {
    id: uid(), token: randomB64(32), code: CODE + randomB64(32), cursor: 0,
    priv: await crypto.subtle.exportKey('jwk', pair.privateKey),
  }
  const pub = toB64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  await remote.createInbox({ id: box.id, token: box.token, code: box.code.slice(CODE.length), pub })
  await setMeta(KEY, plain(box))
  return box
}

/** 停用：中繼站上還沒取走的通知和連線碼一起刪除 */
export async function disconnectInbox(remote: Api = api) {
  const box = await getInbox()
  if (!box) return
  await remote.inboxDelete(box).catch((e) => {
    if (!(e instanceof SyncError && e.status === 401)) throw e
  })
  await db.meta.delete(KEY)
}

async function open(box: Inbox, ct: string): Promise<{ text: string; test: boolean }> {
  const [epk, iv, data] = ct.split('.').map(fromB64)
  const priv = await crypto.subtle.importKey('jwk', box.priv, CURVE, false, ['deriveBits'])
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('raw', epk, CURVE, false, []) }, priv, 256)
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: epk, info: enc.encode('tuntun-note') }, hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(box.id) }, key, data)))
}

type Ui = Pick<ReturnType<typeof useUi>, 'autoBookId' | 'bookId' | 'locked' | 'notify' | 'setAutoSetup'>

/** 取回背景收到的通知並依序記帳。沒有連線捷徑時不會發出請求 */
export async function pullInbox(ui: Ui, remote: Api = api): Promise<number> {
  const box = await getInbox()
  if (!box || box.error) return 0
  let saved = 0
  let todo = 0
  let single = ''
  let cursor = box.cursor
  try {
    for (;;) {
      const { items, more } = await remote.inboxPull(box, cursor)
      for (const it of items) {
        let note: Awaited<ReturnType<typeof open>> | null = null
        try {
          note = await open(box, it.ct)
        } catch (e) {
          console.error('[inbox] 無法解密', e)
          await addLog({ at: it.at, text: '', status: 'incomplete', message: '收到一則通知但無法解密，請重新連線捷徑' })
        }
        if (note?.test) {
          await patch(box.id, { testedAt: it.at })
          ui.notify('捷徑連線成功')
        } else if (note) {
          const { results, added } = await importAll(note.text, await autoBook(ui), '', it.at)
          for (const r of results) if (r.status === 'saved') (saved++, (single = r.message))
          todo += added.length
        }
        // 記完一則才前進；中斷後重來，已記過的會被防重複擋下
        cursor = it.seq
        await patch(box.id, { cursor, lastAt: it.at })
      }
      if (items.length) await remote.inboxAck(box, cursor)
      if (!more) break
    }
  } catch (e) {
    if (e instanceof SyncError && e.status === 401) await patch(box.id, { error: '連線已失效，請重新連線捷徑' })
    else console.warn('[inbox]', errorText(e))
  }
  if (saved || todo) {
    ui.setAutoSetup('done')
    // 上鎖時不顯示金額
    ui.notify(saved === 1 && !todo && !ui.locked ? single : [saved && `已自動記 ${saved} 筆`, todo && `${todo} 則待補`].filter(Boolean).join('，'))
  }
  return saved
}
