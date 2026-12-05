import { describe, expect, it } from 'vitest'
import type { Account, Category, MerchantRule } from '../src/db/types'
import { matchRuleCategory, parseNotifyText } from '../src/io/notifyParser'

const accounts: Account[] = [
  {
    id: 'acc-cathay',
    bookId: 'b1',
    name: '國泰 CUBE 卡',
    type: 'credit',
    currency: 'TWD',
    icon: '💳',
    color: '#7fb59a',
    initialBalance: 0,
    includeInNetWorth: true,
    sortOrder: 0,
    updatedAt: 0,
  },
  {
    id: 'acc-esun',
    bookId: 'b1',
    name: '玉山銀行',
    type: 'bank',
    currency: 'TWD',
    icon: '🏦',
    color: '#85a8c9',
    initialBalance: 0,
    includeInNetWorth: true,
    sortOrder: 1,
    updatedAt: 0,
  },
]

const categories: Category[] = [
  { id: 'cat-food', bookId: 'b1', kind: 'expense', name: '飲食', icon: '🍽️', color: '#e8a87c', sortOrder: 0, updatedAt: 0 },
  { id: 'cat-coffee', bookId: 'b1', kind: 'expense', parentId: 'cat-food', name: '咖啡', icon: '☕', color: '#e8a87c', sortOrder: 0, updatedAt: 0 },
  { id: 'cat-salary', bookId: 'b1', kind: 'income', name: '薪資', icon: '💰', color: '#7fb59a', sortOrder: 0, updatedAt: 0 },
]

const rules: MerchantRule[] = [
  { keyword: '星巴克', categoryId: 'cat-coffee' },
  { keyword: '薪資', categoryId: 'cat-salary' },
]

describe('notifyParser', () => {
  it('解析信用卡 LINE 消費通知並忽略卡號末四碼', () => {
    const raw = '國泰世華信用卡卡號末四碼1234於2026/12/05在星巴克消費NT$165元'
    const res = parseNotifyText(raw, accounts, rules, categories)
    expect(res.kind).toBe('expense')
    expect(res.amount).toBe(165)
    expect(res.date).toBe('2026-12-05')
    expect(res.accountId).toBe('acc-cathay')
    expect(res.note).toBe('星巴克')
    expect(res.categoryId).toBe('cat-coffee')
  })

  it('解析銀行入帳通知', () => {
    const raw = '玉山銀行通知：12/05 帳戶入帳 52,000 元，備註：12月薪資'
    const res = parseNotifyText(raw, accounts, rules, categories)
    expect(res.kind).toBe('income')
    expect(res.amount).toBe(52000)
    expect(res.accountId).toBe('acc-esun')
    expect(res.categoryId).toBe('cat-salary')
  })

  it('依關鍵字自動比對分類且過濾不同收支種類', () => {
    expect(matchRuleCategory('早安星巴克拿鐵', rules, categories, 'expense')).toBe('cat-coffee')
    expect(matchRuleCategory('早安星巴克拿鐵', rules, categories, 'income')).toBeUndefined()
  })
})
