import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../src/db/schema'
import { makeTx } from '../src/db/factory'
import { ensureSeed } from '../src/db/seed'
import { applyPicks, formatLast4, parseLast4 } from '../src/io/autoSetup'

let book = ''
const names = async () => (await db.accounts.orderBy('sortOrder').toArray()).map((a) => `${a.type}:${a.name}${a.last4 ? `#${a.last4}` : ''}`)

describe('自動記帳精靈建立帳戶', () => {
  beforeEach(async () => {
    await Promise.all([db.books.clear(), db.accounts.clear(), db.transactions.clear(), db.categories.clear()])
    book = await ensureSeed()
  })
  it('沒用過的示範帳戶直接改成使用者的銀行，重跑不會重複建立', async () => {
    const picks = [{ bankId: 'bank-sinopac', deposit: true, cards: ['5678', '1234'] }]
    await applyPicks(book, 'TWD', picks, ['LINE Pay'])
    const want = ['cash:現金', 'bank:永豐銀行', 'credit:永豐銀行信用卡 5678#5678', 'credit:永豐銀行信用卡 1234#1234', 'ewallet:LINE Pay']
    expect(await names()).toEqual(want)
    expect(await applyPicks(book, 'TWD', picks, ['LINE Pay'])).toBe(0)
    expect(await names()).toEqual(want)
  })
  it('用過的示範帳戶不動；已有的卡只補末四碼', async () => {
    const card = (await db.accounts.where('type').equals('credit').first())!
    await db.transactions.add(makeTx({ bookId: book, kind: 'expense', date: '2027-01-01', amount: 1, accountId: card.id }))
    await applyPicks(book, 'TWD', [{ bankId: 'bank-esun', deposit: false, cards: [''] }], [])
    await applyPicks(book, 'TWD', [{ bankId: 'bank-esun', deposit: false, cards: ['4321'] }], [])
    expect(await names()).toEqual(['cash:現金', 'bank:銀行帳戶', 'credit:信用卡', 'credit:玉山銀行信用卡#4321'])
  })
  it('改掉填錯的末四碼會更新原本那張卡', async () => {
    await applyPicks(book, 'TWD', [{ bankId: 'bank-esun', deposit: false, cards: ['1234'] }], [])
    await applyPicks(book, 'TWD', [{ bankId: 'bank-esun', deposit: false, cards: ['5678'] }], [])
    expect(await names()).toEqual(['cash:現金', 'bank:銀行帳戶', 'credit:玉山銀行信用卡 5678#5678'])
  })
  it('末四碼可以填多張，格式不對會擋下', () => {
    expect(parseLast4('1234, 5678、1234')).toEqual(['1234', '5678'])
    expect(parseLast4('12345678')).toEqual(['1234', '5678'])
    expect(formatLast4('12345')).toBe('1234, 5')
    expect(formatLast4('1234, ')).toBe('1234') // 倒退刪除時分隔符號跟著消失
    expect(parseLast4('')).toEqual([])
    expect(parseLast4('123')).toBeNull()
  })
})
