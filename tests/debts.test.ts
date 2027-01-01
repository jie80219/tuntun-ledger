import { describe, expect, it } from 'vitest'
import { makeTx } from '../src/db/factory'
import { equalShares, fitShares, netBalances, whoOwesWhom } from '../src/domain/debts'

const pay = (amount: number, payerId: string, shares: Array<[string, number]>, p = {}) =>
  makeTx({ bookId: 'b', kind: 'expense', date: '2026-12-01', amount, accountId: 'x', split: { payerId, shares: shares.map(([memberId, amount]) => ({ memberId, amount })) }, ...p })
const settle = (from: string, to: string, amount: number) => ({ id: from + to + amount, bookId: 'b', from, to, amount, date: '2026-12-02', createdAt: 0, updatedAt: 0 })

describe('拆帳', () => {
  it('除不盡時總和仍等於金額，零頭由付款人吸收', () => {
    expect(equalShares(100, ['a', 'b', 'c'], 'b').map((s) => s.amount)).toEqual([33, 34, 33])
    expect(equalShares(101, ['a', 'b', 'c'], 'c').map((s) => s.amount)).toEqual([34, 33, 34])
    expect(equalShares(1, ['a', 'b'], 'b').map((s) => s.amount)).toEqual([0, 1])
  })
  it('金額改過後依比例重分', () => {
    const out = fitShares(1000, [{ memberId: 'a', amount: 100 }, { memberId: 'b', amount: 200 }])
    expect(out.map((s) => s.amount)).toEqual([333, 667])
  })
  it('三人互相代墊，算出最少的轉帳', () => {
    const net = netBalances([pay(900, 'a', [['a', 300], ['b', 300], ['c', 300]]), pay(300, 'b', [['a', 100], ['b', 100], ['c', 100]])], [])
    expect([...net.values()].reduce((x, y) => x + y, 0)).toBe(0)
    expect(whoOwesWhom(net)).toEqual([{ from: 'c', to: 'a', amount: 400 }, { from: 'b', to: 'a', amount: 100 }])
  })
  it('部分結清、全部結清、多還會反過來', () => {
    const txs = [pay(600, 'a', [['a', 300], ['b', 300]])]
    const left = (...n: number[]) => whoOwesWhom(netBalances(txs, n.map((x) => settle('b', 'a', x))))
    expect(left(100)).toEqual([{ from: 'b', to: 'a', amount: 200 }])
    expect(left(100, 200)).toEqual([])
    expect(left(350)).toEqual([{ from: 'a', to: 'b', amount: 50 }])
  })
  it('幫對方全額代墊；待確認和沒拆帳的不算', () => {
    const txs = [pay(500, 'a', [['b', 500]]), pay(999, 'a', [['b', 999]], { status: 'pending' }), makeTx({ bookId: 'b', kind: 'expense', date: '2026-12-01', amount: 50, accountId: 'x' })]
    expect(whoOwesWhom(netBalances(txs, []))).toEqual([{ from: 'b', to: 'a', amount: 500 }])
  })
})
