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
  /** 轉出但通知沒說轉給誰，之後可能要和另一個帳戶的入帳合併 */
  unnamedTransfer?: boolean
  /** 取消授權、取消交易：沖銷先前那筆 */
  reversal?: boolean
  /** 股票交割，需要證券帳戶才能記成轉帳 */
  settlement?: boolean
  /** 支付工具餘額提領回銀行 */
  walletOut?: boolean
  /** 轉帳、提款另收的手續費 */
  fee?: number
  /** 通知來自 LINE Pay 等支付工具 */
  viaPay?: boolean
  /** 支付工具明講用餘額付款 */
  walletBalance?: boolean
  /** 同一家銀行有多張卡，通知無法分辨 */
  ambiguous?: boolean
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
  [/LINE\s*Pay/i, ['LINE Pay', 'LinePay']],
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
  [/元大/i, ['元大']],
  [/臺灣銀行|台灣銀行|臺銀|台銀/i, ['臺灣銀行', '台灣銀行', '臺銀', '台銀']],
  [/土地銀行|土銀/i, ['土地', '土銀']],
  [/上海商銀|上海銀行/i, ['上海']],
  [/凱基/i, ['凱基']],
  [/新光/i, ['新光']],
  [/遠東|Bankee/i, ['遠東', 'Bankee']],
  [/王道|O-Bank/i, ['王道', 'O-Bank']],
  [/渣打/i, ['渣打']],
  [/台中銀|臺中銀/i, ['台中銀', '臺中銀']],
  [/悠遊付/i, ['悠遊付']],
  [/悠遊卡/i, ['悠遊卡']],
  [/全支付/i, ['全支付']],
  [/全盈/i, ['全盈']],
  [/iPASS|一卡通/i, ['iPASS', '一卡通']],
  [/台灣\s*Pay|臺灣\s*Pay/i, ['台灣Pay', '台灣 Pay', '臺灣Pay']],
  [/icash|愛金卡/i, ['icash', '愛金卡']],
]
const PAY = /LINE\s*Pay|街口|悠遊[付卡]|全支付|全盈|iPASS|一卡通|[台臺]灣\s*Pay|icash|愛金卡/i

/** 通知最先提到的是支付工具，代表由支付工具發出（銀行通知裡的 LINE Pay 只是店名） */
function isFromPay(text: string): boolean {
  const pay = text.search(PAY)
  return pay >= 0 && !BANK_ALIASES.some(([re]) => !PAY.test(re.source) && text.search(re) >= 0 && text.search(re) < pay)
}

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
/** 支付工具的餘額提領是轉回銀行，不是領現金 */
const isWalletOut = (t: string) => isWithdrawal(t) && PAY.test(t) && !/ATM|無卡|領現/i.test(t)
const isCashDeposit = (t: string) => /存現|(?:ATM|現金|無摺).{0,8}存[入款]/i.test(t)
const isTopUp = (t: string) => /儲值|加值/.test(t)
const isSettlement = (t: string) => /交割/.test(t)
const isReversal = (t: string) => /取消(?:授權|交易)|(?:授權|交易)(?:已)?取消/.test(t)

function detectKind(text: string): Exclude<TxKind, 'adjust'> {
  if (/退刷|刷退|退款|退貨/.test(text) || isReversal(text)) return 'income'
  if (isCardPayment(text) || isWithdrawal(text) || isCashDeposit(text) || isTopUp(text) || isSettlement(text)) return 'transfer'
  const card = /刷卡|消費/.test(text)
  // 「轉入」後面直接接金額是收到錢；接帳戶名稱是轉出去
  const incoming = /入帳|存入|轉帳收入|匯入|轉入\s*(?:您|你|金額|NT|\$|新[台臺]幣|\d)/.test(text)
  if (!card && !incoming && /轉帳成功|跨行轉帳|轉帳支出|轉帳扣款|轉出|匯出/.test(text)) return 'transfer'
  if (/入帳|轉入|存入|存款|匯入|薪資|利息|股利|已?收款(?!人|方)|收到款項|轉帳收入/.test(text) && !card && !/扣款|扣繳|付款(?!人|方)/.test(text)) return 'income'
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
    .replace(/(?:額度|餘額(?!付款|支付|扣)|手續費|折抵|折扣|回饋(?!金?入帳))[^\d\n]{0,10}[\d,]+(?:\.\d+)?\s*[元點]?/g, ' ')

  const num = (v: string | undefined) => {
    const n = Number((v ?? '').replace(/,/g, ''))
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  const detect = (cleaned: string): { amount?: number; currency?: string } => {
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
  // 有折抵時以實付為準
  const paid = cleaned.match(/(?:實付|實際付款|實際扣款|實扣)(?:金額)?([^\n]*)/)?.[1]
  const real = paid ? detect(/^[:\s]*\d/.test(paid) ? `$${paid.replace(/^[:\s]*/, '')}` : paid) : {}
  return real.amount ? real : detect(cleaned)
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

const tailsIn = (text: string) =>
  [...text.matchAll(/(?:末四碼|後四碼|末4碼|後4碼|末碼|尾數|\*)[^\d\n]{0,4}(\d{4})(?!\d)/g)].map((m) => m[1])
const hasTail = (a: Account, tail: string) => a.last4 === tail || a.name.includes(tail)

/** 帳戶名稱是不是屬於文字裡提到的銀行或支付工具 */
export function isSameBank(text: string, a: Account): boolean {
  return !!matchAccountByText(text, [{ ...a, archived: false }])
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
  const tails = texts.flatMap(tailsIn)
  for (const tail of tails) {
    // 不同銀行的末四碼可能相同，先看銀行也對得上的
    const hits = preferred.filter((a) => !a.archived && hasTail(a, tail))
    const hit = hits.find((a) => texts.some((t) => isSameBank(t, a))) ?? hits[0]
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

/** 轉入對象後面還接著人名，代表是轉給同一家銀行的別人 */
function isOtherPerson(seg: string, to: Account): boolean {
  if (/本人|自己/.test(seg)) return false
  const tail = seg.match(/\d{4}(?!\d)/)?.[0]
  if (tail && to.last4 && /末|尾|\*|帳號/.test(seg)) return tail !== to.last4
  let rest = seg.split(to.name).join(' ')
  for (const [re] of BANK_ALIASES) rest = rest.replace(new RegExp(re.source, 'gi'), ' ')
  rest = rest.replace(/世華|銀行|商銀|商業|帳戶|帳號|存款|活儲|約定|轉帳|交易|成功|完成|金額|新台幣|手續費|餘額|備註|日期|時間|末[四4]?碼|後[四4]碼|尾數/g, ' ')
  return /\p{Script=Han}{2,}/u.test(rest)
}

const MONEY_TYPES: Account['type'][] = ['bank', 'ewallet', 'cash']

/** 全形轉半形，並去掉刷卡通知結尾的固定警語（含帳單、手續費、截止等字，會干擾判斷） */
export const cleanNotifyText = (raw: string) =>
  raw.normalize('NFKC').replace(/(?:實際商店名稱|謹慎理財|循環利率)[\s\S]*$/, '').trim()

/** 解析銀行／信用卡／LINE Pay 通知文字；hint 是捷徑指定的帳戶或銀行名稱 */
export function parseNotifyText(
  raw: string,
  accounts: Account[],
  rules: MerchantRule[],
  categories?: Category[],
  hint = '',
): ParsedNotify {
  const text = cleanNotifyText(raw)
  const kind = detectKind(text)
  const { amount, currency } = extractAmount(text)
  const date = extractDate(text)
  const tm = text.match(TIME)
  const time = tm ? `${tm[1].padStart(2, '0')}:${tm[2]}` : undefined
  const cardPayment = kind === 'transfer' && isCardPayment(text)
  const texts = hint ? [hint, text] : [text]

  const viaPay = isFromPay(hint ? `${hint}\n${text}` : text)
  const live = accounts.filter((a) => !a.archived)
  const settlement = kind === 'transfer' && !cardPayment && isSettlement(text)
  const base = { amount, currency, date, time, viaPay, settlement, reversal: isReversal(text) }

  let acc: Account | undefined
  let to: Account | undefined
  let outKind = kind
  let unnamedTransfer = false
  let ambiguous = false
  let walletOut = false
  if (cardPayment) {
    const cards = live.filter((a) => a.type === 'credit')
    acc = findAccount(texts, accounts, MONEY_TYPES, true)
    const paidBy = cards.filter((c) => acc && c.credit?.payFromAccountId === acc.id)
    to = findAccount([text], accounts, ['credit'], true) ?? (paidBy.length === 1 ? paidBy[0] : undefined) ?? findAccount(texts, accounts, ['credit'], true) ?? (cards.length === 1 ? cards[0] : undefined)
    acc ??= live.find((a) => a.id === to?.credit?.payFromAccountId)
  } else if (settlement) {
    const assets = live.filter((a) => a.type === 'asset')
    const broker = assets.find((a) => /證券|股票|投資|券商|複委託/.test(a.name)) ?? (assets.length === 1 ? assets[0] : undefined)
    const bank = findAccount(texts, accounts, ['bank'], true)
    ;[acc, to] = /入帳|存入|應收|撥入/.test(text) ? [broker, bank] : [bank, broker]
  } else if (kind === 'transfer' && isCashDeposit(text)) {
    acc = live.find((a) => a.type === 'cash')
    to = findAccount(texts, accounts, ['bank'], true)
    // 沒有現金帳戶就只記存入
    if (!acc) [acc, to, outKind] = [to, undefined, 'income']
  } else if (kind === 'transfer' && isTopUp(text)) {
    to = findAccount(texts, accounts, ['ewallet'], true)
    const others = accounts.filter((a) => a.id !== to?.id)
    acc = findAccount(texts, others, /信用卡|刷卡/.test(text) ? ['credit'] : ['bank'], true) ?? findAccount(texts, others, ['bank', 'credit'], true)
  } else if (kind === 'transfer' && isWalletOut(text)) {
    walletOut = true
    acc = findAccount(texts, accounts, ['ewallet'], true)
    const banks = live.filter((a) => a.type === 'bank')
    to = findAccount(texts, banks, ['bank'], true) ?? (banks.length === 1 ? banks[0] : undefined)
  } else if (kind === 'transfer') {
    let rest = text
    if (isWithdrawal(text)) to = live.find((a) => a.type === 'cash')
    else {
      const segs = [...text.matchAll(/(?:轉入|匯入|轉給|匯給|給|至|到)\s*([^,。\n]{1,24})/g)]
      for (const m of segs) {
        to = findAccount([m[1]], accounts, MONEY_TYPES, true)
        if (!to) continue
        rest = text.replace(m[0], ' ')
        if (isOtherPerson(m[1], to)) [to, outKind] = [undefined, 'expense']
        break
      }
      unnamedTransfer = !segs.length
    }
    acc = findAccount(hint ? [hint, rest] : [rest], accounts.filter((a) => a.id !== to?.id), MONEY_TYPES)
  } else {
    const debit = /金融卡|Debit/i.test(text)
    const byCard = /信用卡|刷卡|消費|退刷|刷退|卡號|末四碼|末碼/.test(text) && !debit
    if (byCard) {
      // 明講信用卡時不退回存款帳戶，寧可請使用者補
      acc = findAccount(texts, accounts, ['credit'], /信用卡/.test(text))
      if (acc?.type === 'credit') {
        const tails = tailsIn(text)
        const exact = tails.some((t) => hasTail(acc!, t)) || texts.some((t) => t.toLowerCase().includes(acc!.name.trim().toLowerCase()))
        // 已填末四碼卻對不上的卡不可能是這張
        const same = live.filter((a) => a.type === 'credit' && !(tails.length && a.last4 && !tails.includes(a.last4)) && texts.some((t) => isSameBank(t, a)))
        if (!exact) {
          acc = same[0]
          ambiguous = same.length !== 1
        }
      }
    } else if (kind === 'expense') acc = findAccount(texts, accounts, ['bank'], true) ?? findAccount(texts, accounts, MONEY_TYPES)
    else acc = findAccount(texts, accounts, MONEY_TYPES)
  }

  const fee = outKind !== 'income' && (kind === 'transfer' && !cardPayment) ? Number(text.match(/手續費[^\d\n]{0,6}([\d,]+)/)?.[1]?.replace(/,/g, '') ?? 0) || undefined : undefined
  const note = extractMerchant(text)
  const ruleKind = outKind === 'transfer' ? undefined : outKind
  const categoryId = ruleKind && ((note ? matchRuleCategory(note, rules, categories, ruleKind) : undefined) ?? matchRuleCategory(text, rules, categories, ruleKind))

  return {
    ...base, kind: outKind, accountId: ambiguous ? undefined : acc?.id, toAccountId: to?.id,
    cardPayment, walletOut, unnamedTransfer, ambiguous, fee, walletBalance: /餘額(?:付款|支付|扣)|帳戶(?:付款|餘額)|使用.{0,6}帳戶/.test(text), note, categoryId,
  }
}
