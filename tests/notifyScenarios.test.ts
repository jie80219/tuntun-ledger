import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db/schema'
import { makeTx } from '../src/db/factory'
import type { Account } from '../src/db/types'
import { addTodo, getTodos, importNotification, previewNotification, removeTodo, setPayLinks } from '../src/io/notifyImport'
import { account, credit } from './helpers'

// 通知格式多為推測，用來固定各種情境的記帳方向
const ACCOUNTS: Account[] = [
  account({ id: '玉', name: '玉山銀行' }),
  account({ id: '國', name: '國泰世華' }),
  account({ id: '卡', name: '國泰 CUBE 卡', type: 'credit', credit: credit({ autopay: 'off', payFromAccountId: '國' }) }),
  account({ id: 'L', name: 'LINE Pay', type: 'ewallet' }),
  account({ id: '街', name: '街口支付', type: 'ewallet' }),
  account({ id: '悠', name: '悠遊卡', type: 'ewallet' }),
  account({ id: '現', name: '現金', type: 'cash' }),
]
const run = (t: string, hint?: string) => importNotification(t, 'b', hint)
const all = async () => (await db.transactions.toArray()).sort((a, b) => b.amount - a.amount || a.createdAt - b.createdAt)
const show = async () =>
  (await all()).map((t) => `${{ expense: '−', income: '＋', transfer: '→', adjust: '' }[t.kind]}${t.accountId}${t.toAccountId ?? ''}${t.amount}`).join(' ')

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 1, 12) })
  await Promise.all([db.transactions.clear(), db.accounts.clear(), db.meta.clear()])
  await db.accounts.bulkAdd(ACCOUNTS)
})

describe('通知情境', () => {
  it.each([
    // 轉帳
    ['玉山銀行轉出500元給王小明', '−玉500'],
    ['玉山銀行轉入800元', '＋玉800'],
    ['玉山銀行轉出5000元至本人國泰世華', '→玉國5000'],
    ['玉山銀行轉帳成功 NT$5,000元 轉入國泰世華', '→玉國5000'],
    ['玉山銀行轉出500元至國泰世華王小明', '−玉500'],
    ['玉山銀行轉帳成功3000元', '−玉3000'],
    ['玉山銀行轉出500元給小王，手續費15元', '−玉500 −玉15'],
    ['國泰世華跨行轉帳 手續費15元 轉出金額2,000元至玉山銀行', '→國玉2000 −國15'],
    ['玉山銀行跨行轉帳轉入3000元', '＋玉3000'],
    ['玉山銀行跨行轉帳 轉入金額 NT$3,000元', '＋玉3000'],
    // 提款、存款
    ['玉山銀行ATM提款3000元', '→玉現3000'],
    ['國泰世華無卡提款1000元成功', '→國現1000'],
    ['玉山銀行跨行提款2,000元，手續費5元，餘額8,000元', '→玉現2000 −玉5'],
    ['玉山銀行無卡提款序號已產生，金額2000元', '略'],
    ['玉山銀行ATM存入5000元', '→現玉5000'],
    ['國泰世華ATM存現3000元成功', '→現國3000'],
    // 刷卡
    ['國泰信用卡在全聯消費580元', '−卡580'],
    ['國泰信用卡網路刷卡1290元', '−卡1290'],
    ['國泰信用卡退刷250元', '＋卡250'],
    ['國泰信用卡分期消費12000元，共12期', '−卡12000'],
    ['國泰信用卡預授權交易3000元', '略'],
    ['國泰金融卡消費350元', '−國350'],
    ['國泰信用卡於LINE Pay*全家消費120元', '−卡120'],
    ['國泰信用卡Netflix訂閱扣款390元', '−卡390'],
    ['台新信用卡消費100元', '補'],
    // 扣款、繳費
    ['玉山銀行自動扣繳台電電費1532元', '−玉1532'],
    ['玉山銀行代繳水費320元', '−玉320'],
    ['國泰世華扣款電信費699元', '−國699'],
    ['玉山銀行繳費成功，牌照稅7120元', '−玉7120'],
    ['玉山銀行自動扣繳保費3500元', '−玉3500'],
    ['玉山銀行扣繳國泰信用卡費8000元', '→玉卡8000'],
    ['玉山銀行房貸本息扣款18000元', '−玉18000'],
    ['國泰信用卡自動扣繳電信費500元', '−卡500'],
    // 電子支付
    ['LINE Pay付款成功120元', '−L120'],
    ['LINE Pay使用國泰信用卡付款150元', '−卡150'],
    ['LINE Pay餘額付款120元', '−L120'],
    ['街口支付付款成功，使用街口帳戶85元', '−街85'],
    ['玉山銀行儲值街口支付500元成功', '→玉街500'],
    ['國泰信用卡悠遊卡自動儲值500元', '→卡悠500'],
    ['悠遊付付款成功100元', '補'],
    ['LINE Pay轉帳成功200元給好友小王', '−L200'],
    ['街口支付已收款300元', '＋街300'],
    ['LINE Pay消費200元，點數折抵50元，實付150元', '−L150'],
    ['LINE Pay付款 折抵50元 付款金額150元', '−L150'],
    ['LINE Pay退款100元至國泰信用卡', '＋卡100'],
    // 支付工具提領是轉回銀行，不是領現金
    ['LINE Pay\n提領完成\nNT$500\n提領帳戶 玉山銀行\n手續費 NT$15', '→L玉500 −L15'],
    ['玉山銀行 入帳通知 LINE Pay 提領 轉入NT$500元', '→L玉500'],
    ['LINE Pay提領500元成功', '補'],
    // 其他
    ['玉山銀行股票交割扣款35000元', '補'],
    ['玉山銀行薪資入帳52000元', '＋玉52000'],
    ['國泰世華存款利息入帳20元', '＋國20'],
  ])('%s → %s', async (text, want) => {
    const r = await run(text)
    expect(r.status === 'saved' ? await show() : { skipped: '略', incomplete: '補' }[r.status]).toBe(want)
  })

  it('有證券帳戶時，股票交割記成轉帳', async () => {
    await db.accounts.add(account({ id: '證', name: '元大證券', type: 'asset' }))
    await run('玉山銀行股票交割扣款35000元')
    await run('玉山銀行股票交割款入帳20000元')
    expect(await show()).toBe('→玉證35000 →證玉20000')
  })
})

describe('多個通知來源', () => {
  it('LINE Pay 綁信用卡：記到卡片，和銀行通知合併成一筆', async () => {
    await setPayLinks('b', { L: '卡' })
    await run('LINE Pay付款成功120元')
    expect((await run('國泰信用卡消費120元')).status).toBe('skipped')
    await run('LINE Pay餘額付款60元')
    expect(await show()).toBe('−卡120 −L60')
  })
  it('LINE Pay 提領沒寫銀行時用綁定的帳戶，再和銀行入帳合併', async () => {
    await setPayLinks('b', { L: '玉' })
    await run('LINE Pay提領500元成功')
    expect((await run('玉山銀行轉入500元')).status).toBe('skipped')
    expect(await show()).toBe('→L玉500')
  })
  it.each([['LINE Pay付款成功120元', '國泰信用卡消費120元'], ['國泰信用卡消費120元', 'LINE Pay付款成功120元']])('沒設定綁定時也會合併到實際扣款的卡片', async (a, b) => {
    await run(a)
    await run(b)
    expect(await show()).toBe('−卡120')
  })
  it('時間差太久或金額不同就是兩筆', async () => {
    await run('LINE Pay付款成功120元')
    await run('國泰信用卡消費130元')
    vi.setSystemTime(new Date(2027, 0, 1, 13))
    await run('國泰信用卡消費120元')
    expect(await all()).toHaveLength(3)
  })
  it('沒寫對象的轉帳，等另一家銀行入帳通知後合併', async () => {
    await run('玉山銀行轉帳成功3000元')
    await run('國泰世華入帳3000元')
    expect(await show()).toBe('→玉國3000')
  })
  it('手續費不會被拿去和入帳合併', async () => {
    await run('玉山銀行轉帳成功3000元，手續費15元')
    await run('國泰世華入帳15元')
    expect((await show()).split(' ').sort()).toEqual(['−玉3000', '−玉15', '＋國15'].sort())
  })
  it.each([['國泰世華薪資入帳5000元', '玉山銀行轉帳成功5000元'], ['玉山銀行轉帳成功5000元', '國泰世華薪資入帳5000元']])('薪資不會和剛好同額的轉帳合併', async (a, b) => {
    await run(a)
    await run(b)
    expect((await all()).map((t) => t.kind).sort()).toEqual(['expense', 'income'])
  })
  it('餘額付款和同額刷卡是兩筆', async () => {
    await run('LINE Pay餘額付款120元')
    await run('國泰信用卡消費120元')
    expect((await show()).split(' ').sort()).toEqual(['−L120', '−卡120'].sort())
  })
  it('時間隔太久的同額入帳不會被當成互轉', async () => {
    await run('國泰世華薪資入帳5000元')
    vi.setSystemTime(new Date(2027, 0, 1, 18))
    await run('玉山銀行轉出5000元至國泰世華')
    expect(await show()).toBe('＋國5000 →玉國5000')
  })
  it('週期記帳已經產生的訂閱不重複記', async () => {
    await db.transactions.add(makeTx({ bookId: 'b', kind: 'expense', date: '2026-12-31', amount: 390, accountId: '卡', recurringId: 'r1', autoKey: 'r:r1:2026-12-31' }))
    expect((await run('國泰信用卡Netflix訂閱扣款390元')).status).toBe('skipped')
  })
  it('取消授權只沖銷記過的消費', async () => {
    expect((await run('國泰信用卡消費800元取消授權')).status).toBe('skipped')
    await run('國泰信用卡消費800元')
    await run('國泰信用卡消費800元取消授權')
    expect((await all()).map((t) => t.kind).sort()).toEqual(['expense', 'income'])
  })
})

describe('同銀行多張卡', () => {
  beforeEach(() => db.accounts.bulkAdd([account({ id: '卡2', name: '國泰蝦皮卡', type: 'credit', last4: '5678' })]))
  it('用末四碼分辨；分不出來就請使用者補', async () => {
    await run('國泰信用卡末四碼5678消費100元')
    expect(await show()).toBe('−卡2100')
    expect((await run('國泰信用卡消費90元')).status).toBe('incomplete')
    // 卡2 已填末四碼又對不上，只剩 CUBE 卡
    await run('國泰信用卡末四碼1111消費80元')
    expect(await show()).toBe('−卡2100 −卡80')
  })
})

describe('末四碼與實付', () => {
  it('不同銀行末四碼相同時看銀行', async () => {
    await db.accounts.bulkAdd([account({ id: '玉卡', name: '玉山信用卡', type: 'credit', last4: '1234', sortOrder: -1 }), account({ id: '國卡', name: '國泰蝦皮卡', type: 'credit', last4: '1234' })])
    await run('國泰信用卡末四碼1234消費800元')
    expect(await show()).toBe('−國卡800')
  })
  it('實付金額保留外幣', async () => {
    await db.fxRates.put({ base: 'USD', quote: 'TWD', date: '2027-01-01', rate: 32, source: 't', fetchedAt: 0 })
    await run('國泰信用卡消費USD 100，實付USD 90')
    expect((await all())[0].original).toMatchObject({ currency: 'USD', amount: 9000 })
  })
})

describe('試讀與待補', () => {
  it('試讀不寫入資料', async () => {
    expect(await previewNotification('國泰信用卡在全聯消費100元', 'b')).toMatchObject({ status: 'ok', message: '國泰 CUBE 卡 支出 NT$100' })
    expect(await all()).toHaveLength(0)
  })
  it('待補的通知會保存，同一則不重複', async () => {
    const r = await run('國泰信用卡消費成功')
    const t = await addTodo('b', r, '')
    await addTodo('b', r, '')
    expect(await getTodos('b')).toHaveLength(1)
    await removeTodo('b', t.id)
    expect(await getTodos('b')).toHaveLength(0)
  })
})
