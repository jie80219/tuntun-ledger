import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db/schema'
import { getLog, importAll, importNotification, splitNotifications } from '../src/io/notifyImport'
import { parseNotifyText } from '../src/io/notifyParser'
import { account, credit } from './helpers'

const accounts = [
  account({ id: 'cathay', name: '國泰世華' }),
  account({ id: 'esun', name: '玉山銀行' }),
  account({ id: 'cash', name: '現金', type: 'cash' }),
  account({ id: 'card', name: '國泰 CUBE 卡', type: 'credit', credit: credit({ autopay: 'off', payFromAccountId: 'cathay' }) }),
]
const run = (t: string, hint?: string) => importNotification(t, 'b', hint)
const all = () => db.transactions.toArray()

describe('通知直接記帳', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 1, 12) })
    await db.transactions.clear()
    await db.accounts.clear()
    await db.accounts.bulkAdd(accounts)
  })

  it('刷卡記到卡片而不是同銀行的存款，跨年日期算去年', async () => {
    expect((await run('國泰世華信用卡12/31在全聯消費NT$1,280元，末四碼1234')).status).toBe('saved')
    expect(await all()).toMatchObject([{ kind: 'expense', accountId: 'card', amount: 1280, date: '2026-12-31', note: '全聯', status: 'confirmed' }])
  })
  it('可用額度與餘額不會被當成金額', async () => {
    await run('國泰信用卡消費 可用額度NT$50,000元 本次金額NT$300元')
    await run('玉山銀行 轉帳支出 NT$800元 餘額 NT$20,000元')
    expect((await all()).map((t) => t.amount).sort()).toEqual([300, 800])
  })
  it('自己帳戶互轉記成轉帳，轉給別人記成支出', async () => {
    await run('玉山銀行 轉帳成功 NT$5,000元 轉入國泰世華')
    await run('【玉山銀行】您的帳戶於12/31轉出NT$600元至國泰世華')
    await run('玉山銀行 轉帳成功 NT$700元 轉入 王小明')
    const t = await all()
    expect(t.find((x) => x.amount === 5000)).toMatchObject({ kind: 'transfer', accountId: 'esun', toAccountId: 'cathay' })
    expect(t.find((x) => x.amount === 600)).toMatchObject({ kind: 'transfer', accountId: 'esun', toAccountId: 'cathay' })
    expect(t.find((x) => x.amount === 700)).toMatchObject({ kind: 'expense', accountId: 'esun' })
  })
  it.each([[0, 1], [1, 0]])('互轉的兩則通知不論先後只留一筆轉帳', async (a, b) => {
    const msgs = ['玉山銀行 轉帳成功 NT$5,000元 轉入國泰世華', '國泰世華 帳戶入帳 NT$5,000元']
    await run(msgs[a])
    await run(msgs[b])
    expect(await all()).toMatchObject([{ kind: 'transfer', amount: 5000 }])
    expect(await all()).toHaveLength(1)
  })
  it('自動扣繳、提款、退刷、入帳', async () => {
    await run('玉山銀行 12/31 自動扣繳 台電電費 1,532元 扣款成功')
    await run('玉山銀行 ATM提款 3,000元')
    await run('國泰信用卡退刷 250元')
    await run('玉山銀行 薪資入帳 52,000元')
    const t = await all()
    expect(t.find((x) => x.amount === 1532)).toMatchObject({ kind: 'expense', accountId: 'esun', note: '台電電費' })
    expect(t.find((x) => x.amount === 3000)).toMatchObject({ kind: 'transfer', accountId: 'esun', toAccountId: 'cash' })
    expect(t.find((x) => x.amount === 250)).toMatchObject({ kind: 'income', accountId: 'card' })
    expect(t.find((x) => x.amount === 52000)).toMatchObject({ kind: 'income', accountId: 'esun' })
  })
  it('繳信用卡款是轉帳', async () => {
    await run('國泰世華 信用卡款自動扣繳 NT$12,000元')
    expect(await all()).toMatchObject([{ kind: 'transfer', accountId: 'cathay', toAccountId: 'card', amount: 12000 }])
  })
  it('已開自動扣款的卡片只更新金額', async () => {
    await db.accounts.update('card', { credit: credit({ payFromAccountId: 'cathay', statementDay: 5, dueDay: 31, autopaySince: '2026-12-01', autopayConfirm: true }) })
    await db.transactions.add({ id: 'x', bookId: 'b', kind: 'expense', date: '2026-12-01', accountId: 'card', amount: 11000, note: '', tags: [], status: 'confirmed', createdAt: 0, updatedAt: 0 })
    await run('國泰世華 12/31 信用卡款自動扣繳 NT$12,000元')
    const t = (await all()).filter((x) => x.kind === 'transfer')
    expect(t).toHaveLength(1)
    expect(t[0]).toMatchObject({ status: 'confirmed', amount: 12000, toAmount: 12000, date: '2026-12-31' })
  })
  it('驗證碼、失敗、帳單提醒、廣告都不記', async () => {
    for (const t of ['國泰信用卡 網路交易驗證碼 123456 金額NT$500元', '國泰信用卡刷卡失敗 NT$500元', '國泰信用卡本期應繳金額 NT$5,000元 繳款截止日1/20', '國泰信用卡消費滿3,000元送300元', '早安'])
      expect((await run(t)).status).toBe('skipped')
    expect(await all()).toHaveLength(0)
  })
  it('有時間的同一則只記一次；沒有時間的只擋短時間重送', async () => {
    const timed = '國泰信用卡 12/31 10:20 在全聯消費 100元'
    const plain = '國泰信用卡在超商消費 50元'
    await run(timed)
    await run(plain)
    expect((await run(plain)).status).toBe('skipped')
    vi.setSystemTime(new Date(2027, 0, 1, 15))
    expect((await run(timed)).status).toBe('skipped')
    expect((await run(plain)).status).toBe('saved')
    expect(await all()).toHaveLength(3)
  })
  it('通知沒寫銀行時用捷徑指定的帳戶，都認不出就不亂記', async () => {
    expect((await run('在全聯消費 100元')).status).toBe('incomplete')
    expect(await all()).toHaveLength(0)
    await run('在全聯消費 100元', '國泰')
    expect(await all()).toMatchObject([{ accountId: 'card' }])
  })
  it('外幣用快取匯率換算並加海外手續費', async () => {
    await db.fxRates.put({ base: 'USD', quote: 'TWD', date: '2026-12-31', rate: 32, source: 't', fetchedAt: 0 })
    await run('國泰信用卡12/31消費 US$10.00')
    expect(await all()).toMatchObject([{ amount: 325, original: { currency: 'USD', amount: 1000 } }])
  })
  it('末四碼分辨同銀行的卡片', () => {
    const list = [...accounts, account({ id: 'card2', name: '國泰 5678', type: 'credit' })]
    expect(parseNotifyText('國泰信用卡末四碼5678消費100元', list, []).accountId).toBe('card2')
  })
  it('永豐 LINE 刷卡通知：用「末碼」分辨卡片', () => {
    const text = '永豐銀行\n幣別：新台幣\n金額：TWD$ 78\n商店：測試商店\n末碼：5678(正卡)\n時間：2027-01-01 20:55:32\n實際商店名稱及消費金額請以信用卡帳單列示為準，本記錄僅供參考。'
    const list = [
      account({ id: 'bank', name: '永豐銀行' }),
      account({ id: 'other', name: '永豐 大戶卡', type: 'credit' }),
      account({ id: 'mine', name: '永豐 5678', type: 'credit' }),
    ]
    expect(parseNotifyText(text, list, [])).toMatchObject({ kind: 'expense', amount: 78, date: '2027-01-01', time: '20:55', accountId: 'mine', note: '測試商店' })
  })
  it('永豐真實通知：警語不干擾，App 與 LINE 各一則只記一筆', async () => {
    await db.accounts.bulkAdd([account({ id: 'sino', name: '永豐' }), account({ id: 'sport', name: '永豐 Green/Sport', type: 'credit' })])
    const msg = '永豐貴賓您好，末四碼4501感謝01/01 11:29刷卡台幣27元，商店名稱:WEMO SCOOTER，實際商店名稱請以信用卡帳單列示為準。謹慎理財信用至上循環利率'
    expect((await run('永豐大咖\n永豐大咖\n\n' + msg + '6.75%-15%，預借現金手續費3.5%+100元，繳款截止日請見帳單')).status).toBe('saved')
    expect((await run('LINE\n永豐銀行\n\n' + msg + '...')).status).toBe('skipped')
    expect(await all()).toMatchObject([{ kind: 'expense', accountId: 'sport', amount: 27, time: '11:29', note: 'WEMO SCOOTER' }])
  })
  it('LinePayMoney 這種沒有空格的帳戶名稱也認得', async () => {
    await db.accounts.bulkAdd([account({ id: 'lp', name: 'LinePayMoney', type: 'ewallet' }), account({ id: 'first', name: '一銀' })])
    await run('LINE Pay Money 提領 NT$500元 至第一銀行')
    expect(await all()).toMatchObject([{ kind: 'transfer', accountId: 'lp', toAccountId: 'first', amount: 500 }])
  })
  it('略過的通知也留下紀錄和原因', async () => {
    await importAll('國泰信用卡刷卡失敗 NT$500元', 'b')
    expect((await getLog())[0]).toMatchObject({ status: 'skipped', message: expect.stringContaining('不是已完成') })
  })
  it('多則用 === 分隔', () => {
    expect(splitNotifications('a 1\n===\nb\n===\n')).toEqual(['a 1', 'b'])
  })
})
