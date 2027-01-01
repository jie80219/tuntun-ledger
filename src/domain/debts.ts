import type { Settlement, Split, Transaction } from '../db/types'

/** 均分；除不盡的零頭由付款人先吸收，再依序分給其他人 */
export function equalShares(amount: number, memberIds: string[], payerId?: string): Split['shares'] {
  const ids = [...new Set(memberIds)]
  if (!ids.length) return []
  const base = Math.floor(amount / ids.length)
  let rest = amount - base * ids.length
  const order = [...ids].sort((a, b) => Number(b === payerId) - Number(a === payerId))
  const extra = new Map(order.map((id) => [id, rest-- > 0 ? 1 : 0]))
  return ids.map((memberId) => ({ memberId, amount: base + extra.get(memberId)! }))
}

/** 交易金額之後被改過（例如待確認改成實際金額）時，依原比例重新分配，總和一定等於金額 */
export function fitShares(amount: number, shares: Split['shares']): Split['shares'] {
  const sum = shares.reduce((s, x) => s + x.amount, 0)
  if (sum === amount || sum <= 0) return shares
  const exact = shares.map((s) => (s.amount * amount) / sum)
  const out = exact.map(Math.floor)
  let rest = amount - out.reduce((a, b) => a + b, 0)
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0])
  for (const [, i] of order) if (rest-- > 0) out[i]++
  return shares.map((s, i) => ({ ...s, amount: out[i] }))
}

export function isEqualSplit(amount: number, split: Split): boolean {
  const equal = new Map(equalShares(amount, split.shares.map((s) => s.memberId), split.payerId).map((s) => [s.memberId, s.amount]))
  return split.shares.every((s) => equal.get(s.memberId) === s.amount)
}

/** 金額改變時更新拆帳：原本均分就重新均分，自訂的依比例調整 */
export function resizeSplit(oldAmount: number, amount: number, split: Split): Split {
  const shares = isEqualSplit(oldAmount, split) ? equalShares(amount, split.shares.map((s) => s.memberId), split.payerId) : fitShares(amount, split.shares)
  return { ...split, shares }
}

/** 每個人的淨額：正數是別人欠他的，負數是他欠別人的。全部加起來一定是 0 */
export function netBalances(txs: Transaction[], settlements: Settlement[]): Map<string, number> {
  const net = new Map<string, number>()
  const add = (id: string, n: number) => net.set(id, (net.get(id) ?? 0) + n)
  for (const t of txs) {
    if (t.kind !== 'expense' || t.status !== 'confirmed' || !t.split?.shares.length) continue
    for (const s of fitShares(t.amount, t.split.shares)) {
      add(t.split.payerId, s.amount)
      add(s.memberId, -s.amount)
    }
  }
  for (const s of settlements) {
    add(s.from, s.amount)
    add(s.to, -s.amount)
  }
  return net
}

export interface Debt {
  from: string
  to: string
  amount: number
}
/** 用最少的幾次轉帳結清 */
export function whoOwesWhom(net: Map<string, number>): Debt[] {
  const sorted = [...net].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  const owe = sorted.filter(([, n]) => n < 0).map(([id, n]) => ({ id, n: -n })).sort((a, b) => b.n - a.n)
  const due = sorted.filter(([, n]) => n > 0).map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n)
  const out: Debt[] = []
  for (let i = 0, j = 0; i < owe.length && j < due.length; ) {
    const amount = Math.min(owe[i].n, due[j].n)
    out.push({ from: owe[i].id, to: due[j].id, amount })
    if (!(owe[i].n -= amount)) i++
    if (!(due[j].n -= amount)) j++
  }
  return out
}
