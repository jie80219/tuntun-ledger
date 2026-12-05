import type { Account, Category, MerchantRule, TxKind } from '../db/types'
import { today } from '../domain/dates'

export interface ParsedNotify {
  kind: Exclude<TxKind, 'adjust'>
  amount?: number
  date?: string
  accountId?: string
  note?: string
  categoryId?: string
}

const BANK_ALIASES: Array<[RegExp, string[]]> = [
  [/國泰|CUBE/i, ['國泰', 'CUBE']],
  [/中信|中國信託/i, ['中信', '中國信託']],
  [/玉山/i, ['玉山']],
  [/台新|Richart|太陽|玫瑰|GoGo|FlyGo/i, ['台新', 'Richart', 'GoGo', 'FlyGo']],
  [/富邦|Costco|J卡/i, ['富邦', 'J卡']],
  [/永豐|大戶|幣倍|DAWHO/i, ['永豐', '大戶', 'DAWHO']],
  [/LINE\s*Bank|連線銀行/i, ['LINE Bank', '連線']],
  [/LINE\s*Pay/i, ['LINE Pay']],
  [/街口/i, ['街口']],
  [/聯邦|吉鶴/i, ['聯邦', '吉鶴']],
  [/兆豐/i, ['兆豐']],
  [/第一銀行|一銀/i, ['第一', '一銀']],
  [/華南/i, ['華南']],
  [/合庫|合作金庫/i, ['合庫', '合作金庫']],
  [/彰銀|彰化銀行/i, ['彰銀', '彰化']],
  [/郵局|中華郵政/i, ['郵局']],
  [/星展|花旗/i, ['星展', '花旗']],
  [/匯豐|HSBC/i, ['匯豐', 'HSBC']],
  [/樂天/i, ['樂天']],
  [/將來/i, ['將來']],
]

/** 依店家／備註關鍵字比對自動分類規則（不分大小寫） */
export function matchRuleCategory(
  text: string,
  rules: MerchantRule[],
  categories?: Category[],
  kind?: 'expense' | 'income',
): string | undefined {
  const q = text.trim().toLowerCase()
  if (!q) return undefined
  const catMap = categories ? new Map(categories.map((c) => [c.id, c])) : null
  for (const r of rules) {
    const kw = r.keyword.trim().toLowerCase()
    if (!kw || !q.includes(kw)) continue
    if (catMap) {
      const cat = catMap.get(r.categoryId)
      if (!cat || cat.hidden || (kind && cat.kind !== kind)) continue
    }
    return r.categoryId
  }
  return undefined
}

function detectKind(text: string): Exclude<TxKind, 'adjust'> {
  if (/入帳|轉入|存款|匯入|薪資|退刷|退款|已收款|收到款項/.test(text) && !/消費|刷卡|扣款|付款/.test(text)) {
    return 'income'
  }
  if (/轉帳成功|跨行轉帳|轉出至/.test(text) && !/刷卡|消費/.test(text)) {
    return 'transfer'
  }
  return 'expense'
}

function extractAmount(text: string): number | undefined {
  // 先遮罩卡號末四碼、尾數、帳號與時間，避免誤判成金額
  const cleaned = text
    .replace(/(?:卡號|末四碼|尾數|帳號)[：:\s*]*\d{3,}/g, ' ')
    .replace(/\*{2,}\d{3,4}/g, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ')

  const patterns = [
    /(?:NT\$|TWD|新台幣|臺幣|台幣|\$)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
    /([0-9,]+(?:\.[0-9]{1,2})?)\s*元/,
    /(?:金額|消費|刷卡|付款|扣款|入帳|轉入|轉出)[：:\s]*(?:NT\$|TWD|\$)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
  ]
  for (const re of patterns) {
    const m = cleaned.match(re)
    if (m) {
      const n = Number(m[1].replace(/,/g, ''))
      if (Number.isFinite(n) && n > 0) return n
    }
  }
  return undefined
}

function extractDate(text: string): string | undefined {
  const full = text.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/)
  if (full) {
    return `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`
  }
  const md = text.match(/(?<!\d)(\d{1,2})\/(\d{1,2})(?!\d)/)
  if (md) {
    const y = today().slice(0, 4)
    const m = Number(md[1])
    const d = Number(md[2])
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    }
  }
  return undefined
}

export function matchAccountByText(text: string, accounts: Account[]): Account | undefined {
  const active = accounts.filter((a) => !a.archived)
  const lower = text.toLowerCase()
  // 1. 直接比對帳戶名稱（最長優先）
  const byName = [...active]
    .filter((a) => a.name.trim() && lower.includes(a.name.trim().toLowerCase()))
    .sort((a, b) => b.name.length - a.name.length)
  if (byName.length) return byName[0]

  // 2. 依銀行關鍵字別名比對
  for (const [re, keywords] of BANK_ALIASES) {
    if (!re.test(text)) continue
    const hit = active.find((a) => keywords.some((k) => a.name.toLowerCase().includes(k.toLowerCase())))
    if (hit) return hit
  }
  return undefined
}

function extractMerchant(text: string): string | undefined {
  const labeled = text.match(/(?:特約商店|商店名稱|消費商店|商店|店家|商戶|通路|備註)[：:\s]+([^\n\r,，。]+)/)
  if (labeled?.[1]) return labeled[1].trim()

  const at = text.match(/(?:於|在)\s*([^於在\s，,。\n\r]{1,24}?)\s*(?:消費|刷卡|付款|交易|扣款)/)
  if (at?.[1]) return at[1].trim()

  return undefined
}

/** 解析銀行／信用卡／LINE Pay 通知文字 */
export function parseNotifyText(
  raw: string,
  accounts: Account[],
  rules: MerchantRule[],
  categories?: Category[],
): ParsedNotify {
  const text = raw.trim()
  const kind = detectKind(text)
  const amount = extractAmount(text)
  const date = extractDate(text)
  const acc = matchAccountByText(text, accounts)
  const note = extractMerchant(text)
  const ruleKind = kind === 'transfer' ? undefined : kind
  const categoryId =
    (note ? matchRuleCategory(note, rules, categories, ruleKind) : undefined) ??
    matchRuleCategory(text, rules, categories, ruleKind)

  return {
    kind,
    amount,
    date,
    accountId: acc?.id,
    note,
    categoryId,
  }
}
