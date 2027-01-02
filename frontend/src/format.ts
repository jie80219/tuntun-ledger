import { formatMoney } from '../../src/domain/money'
import type { Account, Kind, Txn } from './api'

export const money = (minor: number, sign = false) => formatMoney(minor, 'TWD', { sign })
export const KIND: Record<Kind, string> = {
  opening: '期初餘額', card_purchase: '刷卡', card_refund: '刷卡退款', card_payment: '繳卡費', expense: '支出',
  income: '收入', transfer: '轉帳', withdrawal: '提款', reversal: '沖銷', reclass: '更正分類',
}
export const TYPE: Record<Account['type'], string> = { bank: '銀行', cash: '現金', card: '信用卡', investment: '投資' }
export const SOURCE: Record<string, string> = { shortcut: '捷徑', csv: '匯入明細', manual: '手動' }
export const FIELD: Record<string, string> = { kind: '種類', account_id: '帳戶', amount_minor: '金額', currency: '幣別', occurred_at: '時間' }

/** 把文字金額直接轉成整數，不經過浮點數。TWD 沒有小數 */
export function parseTwd(text: string): number | null {
  const t = text.replace(/,/g, '').trim()
  if (!/^\d{1,13}$/.test(t)) return null
  const n = Number(t)
  return n > 0 && n <= 1_000_000_000_000 ? n : null
}
/** 和 parseTwd 相同，但接受 0 與空白（期初餘額、手續費） */
export const parseTwdOrZero = (text: string) => (/^0*$/.test(text.trim()) ? 0 : parseTwd(text))

/** 本機時間加上時區，例如 2027-01-02T12:30:00+08:00 */
export function rfc3339(local: string): string {
  const d = new Date(local)
  const off = -d.getTimezoneOffset()
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0')
  const time = local.length === 16 ? `${local}:00` : local
  return `${time}${off < 0 ? '-' : '+'}${pad(off / 60)}:${pad(off % 60)}`
}
export function nowLocal(): string {
  const d = new Date()
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}
export const showTime = (iso: string | number) =>
  new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

export const amount = (t: Txn) => {
  if (t.currency !== 'TWD') return `${t.currency} ${t.amount_minor}`
  const sign = ['income', 'card_refund'].includes(t.kind) ? 1 : ['expense', 'card_purchase'].includes(t.kind) ? -1 : 0
  return sign ? money(sign * t.amount_minor, true) : money(t.amount_minor)
}
