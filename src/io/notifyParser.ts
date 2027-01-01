import type { Account, Category, MerchantRule, TxKind } from '../db/types'
import { CURRENCIES } from '../domain/money'
import { today } from '../domain/dates'

export interface ParsedNotify {
  kind: Exclude<TxKind, 'adjust'>
  amount?: number
  /** 通知明寫的幣別；只有「$」時不設定，視為帳戶幣別 */
  currency?: string
  date?: string
  time?: string
  accountId?: string
  toAccountId?: string
  /** 繳信用卡款（銀行 → 信用卡） */
  cardPayment?: boolean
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

const isCardPayment = (t: string) =>
  (/信用卡(?:款|費|帳款|帳單|繳款)|卡費|卡款/.test(t) && /扣繳|扣款|繳款|繳費|繳納|已繳|轉帳/.test(t)) || (/信用卡/.test(t) && /收到.{0,8}繳款/.test(t))
const isWithdrawal = (t: string) => /提款|提領|領現/.test(t)

function detectKind(text: string): Exclude<TxKind, 'adjust'> {
  if (/退刷|刷退|退款|退貨/.test(text)) return 'income'
  if (isCardPayment(text) || isWithdrawal(text)) return 'transfer'
  const card = /刷卡|消費/.test(text)
  const incoming = /入帳|存入|轉帳收入|匯入|轉入(?:您|你)/.test(text)
  if (!card && !incoming && /轉帳成功|跨行轉帳|轉帳支出|轉帳扣款|轉出|匯出/.test(text)) return 'transfer'
  if (/入帳|轉入|存入|存款|匯入|薪資|已收款|收到款項|轉帳收入/.test(text) && !card && !/扣款|扣繳|付款(?!人|方)/.test(text)) return 'income'
  return 'expense'
}

const DATE = /\d{4}[/\-.年]\s*\d{1,2}[/\-.月]\s*\d{1,2}日?|(?<!\d)1\d{2}[/\-.年]\d{1,2}[/\-.月]\d{1,2}日?|(?<![\d/])\d{1,2}(?:\/|月)\d{1,2}(?![\d/])日?/g
const TIME = /(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?(?!\d)/
const NUM = '([0-9][0-9,]*(?:\\.[0-9]{1,2})?)'

const esc = (s: string) => s.replace(/[$.*+?^()|[\]{}\\]/g, '\\$&')
const EXTRA_NAMES: Record<string, string[]> = { USD: ['美金'], JPY: ['日幣', '日元'], KRW: ['韓幣'], THB: ['泰幣'] }
const FOREIGN = CURRENCIES.filter((c) => c.code !== 'TWD').map((c) => {
  const names = [c.code, c.name, ...(EXTRA_NAMES[c.code] ?? [])].map(esc).join('|')
  return { code: c.code, re: new RegExp(`(?:${names}|(?<![A-Z])${esc(c.symbol)})\\s*${NUM}|${NUM}\\s*(?:${names})`, 'i') }
})

function extractAmount(text: string): { amount?: number; currency?: string } {
  // 先遮罩卡號、帳號、日期、時間、額度與餘額，避免誤判成金額
  const cleaned = text
    .replace(/(?:卡號|末四碼|後四碼|末4碼|後4碼|末碼|尾數|帳號)[^\d\n]{0,4}[\d*Xx-]{3,}/g, ' ')
    .replace(/\*{2,}\d{3,4}/g, ' ')
    .replace(DATE, ' ')
    .replace(new RegExp(TIME, 'g'), ' ')
    .replace(/(?:額度|餘額|手續費)[^\d\n]{0,10}[\d,]+(?:\.\d+)?\s*元?/g, ' ')

  const num = (v: string | undefined) => {
    const n = Number((v ?? '').replace(/,/g, ''))
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  const twd = num(cleaned.match(new RegExp(`(?:NT\\$?|NTD|TWD|新台幣|新臺幣|臺幣|台幣)\\s*${NUM}`, 'i'))?.[1])
  if (twd) return { amount: twd, currency: 'TWD' }
  for (const { code, re } of FOREIGN) {
    const m = cleaned.match(re)
    const n = num(m?.[1] ?? m?.[2])
    if (n) return { amount: n, currency: code }
  }
  const yuan = num(cleaned.match(new RegExp(`${NUM}\\s*元`))?.[1])
  if (yuan) return { amount: yuan, currency: 'TWD' }
  for (const re of [`\\$\\s*${NUM}`, `(?:金額|消費|刷卡|付款|扣款|扣繳|入帳|存入|轉入|轉出)[:\\s]*${NUM}`]) {
    const n = num(cleaned.match(new RegExp(re))?.[1])
    if (n) return { amount: n }
  }
  return {}
}

function extractDate(text: string): string | undefined {
  const fmt = (y: number, m: string, d: string) =>
    +m >= 1 && +m <= 12 && +d >= 1 && +d <= 31 ? `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}` : undefined
  const full = text.match(/(\d{4})[/\-.年]\s*(\d{1,2})[/\-.月]\s*(\d{1,2})/)
  if (full) return fmt(+full[1], full[2], full[3])
  const roc = text.match(/(?<!\d)(1\d{2})[/\-.年](\d{1,2})[/\-.月](\d{1,2})/)
  if (roc) return fmt(+roc[1] + 1911, roc[2], roc[3])
  const md = text.match(/(?<![\d/])(\d{1,2})(?:\/|月)(\d{1,2})(?![\d/])/)
  if (!md) return undefined
  const now = today()
  const y = +now.slice(0, 4)
  const date = fmt(y, md[1], md[2])
  // 沒寫年份又落在未來：跨年後才收到去年的通知
  return date && date > now ? fmt(y - 1, md[1], md[2]) : date
}

export function matchAccountByText(text: string, accounts: Account[]): Account | undefined {
  const active = accounts.filter((a) => !a.archived)
  const lower = text.toLowerCase()
  // 1. 直接比對帳戶名稱（最長優先）
  const byName = [...active]
    .filter((a) => a.name.trim() && lower.includes(a.name.trim().toLowerCase()))
    .sort((a, b) => b.name.length - a.name.length)
  if (byName.length) return byName[0]

  // 2. 依銀行關鍵字別名比對，先出現在文字裡的優先
  const banks = BANK_ALIASES.map(([re, keywords]) => ({ at: text.search(re), keywords }))
    .filter((b) => b.at >= 0)
    .sort((a, b) => a.at - b.at)
  for (const { keywords } of banks) {
    const hit = active.find((a) => keywords.some((k) => a.name.toLowerCase().includes(k.toLowerCase())))
    if (hit) return hit
  }
  return undefined
}

/** 同一家銀行常同時有卡片和存款帳戶，先在符合的類型裡找，找不到再看全部 */
function findAccount(texts: string[], accounts: Account[], prefer: Account['type'][], strict = false): Account | undefined {
  const preferred = accounts.filter((a) => prefer.includes(a.type))
  // 帳戶名稱寫了末四碼時，用末四碼分辨同銀行的多張卡
  for (const t of texts)
    for (const m of t.matchAll(/(?:末四碼|後四碼|末4碼|後4碼|末碼|尾數|\*)[^\d\n]{0,4}(\d{4})(?!\d)/g)) {
      const hit = preferred.find((a) => !a.archived && a.name.includes(m[1]))
      if (hit) return hit
    }
  for (const list of strict ? [preferred] : [preferred, accounts])
    for (const t of texts) {
      const hit = matchAccountByText(t, list)
      if (hit) return hit
    }
  return undefined
}

function extractMerchant(text: string): string | undefined {
  const labeled = text.match(/(?:特約商店|商店名稱|消費商店|商店|店家|商戶|通路|備註)[:\s]+([^\n\r,。]+)/)
  if (labeled?.[1]) return labeled[1].trim()

  const t = text.replace(DATE, ' ').replace(new RegExp(TIME, 'g'), ' ')
  const at = t.match(/(?:於|在)\s*([^於在\s,。\n\r]{1,24}?)\s*(?:消費|刷卡|付款|交易|扣款)/)
  if (at?.[1]) return at[1].trim()

  // 自動扣繳：電費、水費、電信費……
  return t.match(/(?:扣繳|代扣|代繳|扣款)[:\s]*([^\d\s,。:$]{1,14}[費稅])/)?.[1]
}

const MONEY_TYPES: Account['type'][] = ['bank', 'ewallet', 'cash']

/** 解析銀行／信用卡／LINE Pay 通知文字；hint 是捷徑指定的帳戶或銀行名稱 */
export function parseNotifyText(
  raw: string,
  accounts: Account[],
  rules: MerchantRule[],
  categories?: Category[],
  hint = '',
): ParsedNotify {
  const text = raw.normalize('NFKC').trim() // 全形數字、符號轉半形
  const kind = detectKind(text)
  const { amount, currency } = extractAmount(text)
  const date = extractDate(text)
  const tm = text.match(TIME)
  const time = tm ? `${tm[1].padStart(2, '0')}:${tm[2]}` : undefined
  const cardPayment = kind === 'transfer' && isCardPayment(text)
  const texts = hint ? [hint, text] : [text]

  let acc: Account | undefined
  let to: Account | undefined
  if (cardPayment) {
    const cards = accounts.filter((a) => a.type === 'credit' && !a.archived)
    acc = findAccount(texts, accounts, MONEY_TYPES, true)
    const paidBy = cards.filter((c) => acc && c.credit?.payFromAccountId === acc.id)
    to = findAccount([text], accounts, ['credit'], true) ?? (paidBy.length === 1 ? paidBy[0] : undefined) ?? findAccount(texts, accounts, ['credit'], true) ?? (cards.length === 1 ? cards[0] : undefined)
    acc ??= accounts.find((a) => a.id === to?.credit?.payFromAccountId && !a.archived)
  } else if (kind === 'transfer') {
    let rest = text
    if (isWithdrawal(text)) to = accounts.find((a) => a.type === 'cash' && !a.archived)
    else
      for (const m of text.matchAll(/(?:轉入|匯入|至|到)\s*([^,。\n]{1,24})/g)) {
        to = findAccount([m[1]], accounts, MONEY_TYPES, true)
        if (!to) continue
        rest = text.replace(m[0], ' ')
        break
      }
    acc = findAccount(hint ? [hint, rest] : [rest], accounts.filter((a) => a.id !== to?.id), MONEY_TYPES)
  } else {
    const byCard = /信用卡|刷卡|消費|退刷|刷退|卡號|末四碼|末碼/.test(text) && !/金融卡|Debit/i.test(text)
    acc = findAccount(texts, accounts, byCard ? ['credit'] : MONEY_TYPES)
  }

  const note = extractMerchant(text)
  const ruleKind = kind === 'transfer' ? undefined : kind
  const categoryId = ruleKind && ((note ? matchRuleCategory(note, rules, categories, ruleKind) : undefined) ?? matchRuleCategory(text, rules, categories, ruleKind))

  return { kind, amount, currency, date, time, accountId: acc?.id, toAccountId: to?.id, cardPayment, note, categoryId }
}
