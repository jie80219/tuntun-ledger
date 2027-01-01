import { db, uid } from '../db/schema'
import { accountTxCount, saveAccount } from '../db/repo'
import type { Account, AccountType } from '../db/types'
import { BANKS } from '../icons'
import { isSameBank } from './notifyParser'

/** 精靈可以選的銀行（BANKS 也放了支付工具和券商） */
export const BANK_IDS = Object.keys(BANKS).filter((id) => !['bank-linepay', 'bank-firstrade'].includes(id))
export const PAYS: Array<{ name: string; icon: string; color: string }> = [
  { name: 'LINE Pay', icon: 'svg:bank-linepay', color: BANKS['bank-linepay'].color },
  { name: '街口支付', icon: '📲', color: '#d0021b' },
  { name: '悠遊付', icon: '📲', color: '#1f6fb5' },
  { name: '悠遊卡', icon: '📲', color: '#3f8fc9' },
  { name: '全支付', icon: '📲', color: '#e07b28' },
  { name: 'iPASS MONEY', icon: '📲', color: '#4a9d5b' },
]

export interface BankPick {
  bankId: string
  deposit: boolean
  /** 每張卡的末四碼；空字串代表只有一張、不填 */
  cards: string[]
}

export const findOwn = (accounts: Account[], name: string, type: AccountType) =>
  accounts.filter((a) => a.type === type && !a.archived && isSameBank(name, a))

const digitGroups = (input: string) => input.normalize('NFKC').replace(/\D/g, '').match(/\d{1,4}/g) ?? []

/** iPhone 數字鍵盤沒有逗號，所以連續輸入、每 4 碼自動分隔成一張卡 */
export const formatLast4 = (input: string) => digitGroups(input).join(', ')

/** 輸入框的末四碼，每 4 碼一張；最後一組不足 4 碼回傳 null */
export function parseLast4(input: string): string[] | null {
  const list = digitGroups(input)
  return list.every((x) => /^\d{4}$/.test(x)) ? [...new Set(list)] : null
}

/** 第一次開啟時建立的示範帳戶還沒用過，就直接改成使用者的銀行，不留一個空帳戶 */
async function unusedSample(accounts: Account[], type: 'bank' | 'credit'): Promise<Account | undefined> {
  const name = type === 'bank' ? '銀行帳戶' : '信用卡'
  const a = accounts.find((x) => x.type === type && x.name === name && !x.archived && !x.initialBalance)
  return a && !(await accountTxCount(a.id)) ? a : undefined
}

/** 依選擇建立帳戶；已經有的不重建，只補末四碼。回傳新增或更新的數量 */
export async function applyPicks(bookId: string, currency: string, picks: BankPick[], pays: string[]): Promise<number> {
  const load = () => db.accounts.where('bookId').equals(bookId).sortBy('sortOrder')
  let accounts = await load()
  let changed = 0
  const put = async (a: Account) => {
    await saveAccount(a)
    changed++
    accounts = await load()
  }
  const blank = (type: AccountType, name: string, icon: string, color: string): Account => ({
    id: uid(), bookId, name, type, currency, initialBalance: 0, icon, color, includeInNetWorth: true,
    sortOrder: Math.max(-1, ...accounts.map((a) => a.sortOrder)) + 1, updatedAt: 0,
  })

  for (const { bankId, deposit, cards } of picks) {
    const bank = BANKS[bankId]
    const look = { icon: `svg:${bankId}`, color: bank.color }
    if (deposit && !findOwn(accounts, bank.name, 'bank').length) {
      const sample = await unusedSample(accounts, 'bank')
      await put(sample ? { ...sample, ...look, name: bank.name } : blank('bank', bank.name, look.icon, look.color))
    }
    for (const last4 of cards) {
      const own = findOwn(accounts, bank.name, 'credit')
      if (last4 ? own.some((a) => a.last4 === last4 || a.name.includes(last4)) : own.length) continue
      // 還沒填末四碼的卡直接補上；填錯改掉的，更新原本那張而不是多建一張
      const edit = own.find((a) => !a.last4 && !/\d{4}/.test(a.name)) ?? own.find((a) => a.last4 && !cards.includes(a.last4))
      if (last4 && edit) {
        await put({ ...edit, last4, name: edit.last4 ? edit.name.replace(edit.last4, last4) : edit.name })
        continue
      }
      const payFromAccountId = findOwn(accounts, bank.name, 'bank')[0]?.id
      const name = `${bank.name}信用卡${last4 ? ` ${last4}` : ''}`
      const sample = await unusedSample(accounts, 'credit')
      const base = sample ?? blank('credit', name, look.icon, look.color)
      await put({
        ...base, ...look, name, last4: last4 || undefined,
        credit: {
          statementDay: 5, dueDay: 20, dueMonthOffset: 0, creditLimit: 0, autopay: 'off', minimumRate: 0.1, autopayConfirm: true, foreignFeeRate: 0.015,
          ...base.credit, payFromAccountId,
        },
      })
    }
  }
  for (const name of pays) {
    const pay = PAYS.find((p) => p.name === name)
    if (pay && !findOwn(accounts, name, 'ewallet').length) await put(blank('ewallet', name, pay.icon, pay.color))
  }
  return changed
}
