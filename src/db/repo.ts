import { db, uid } from './schema'
import { makeTx } from './factory'
import type { Account, Book, Budget, Category, Goal, Recurring, Transaction } from './types'
import { balanceOf } from '../domain/balance'
import { resizeSplit } from '../domain/debts'
import { canon } from '../sync/engine'

const stamp = <T extends { updatedAt: number }>(o: T): T => ({ ...o, updatedAt: Date.now() })

// ---- 交易
export async function saveTx(tx: Partial<Transaction> & Pick<Transaction, 'bookId' | 'kind' | 'date' | 'amount' | 'accountId'>) {
  if (tx.id && (await db.transactions.get(tx.id))) {
    const next = stamp(tx as Transaction)
    if (!next.split) delete next.split
    if (next.autoKey == null) delete next.autoKey
    await db.transactions.put(next)
    return next.id
  }
  const created = makeTx({ ...tx, createdBy: tx.createdBy ?? (await db.shares.get(tx.bookId))?.memberId })
  await db.transactions.add(created)
  return created.id
}

/** 開著編輯畫面時，這筆是不是被其他成員改掉或刪掉了 */
export async function changedSince(opened: Transaction): Promise<boolean> {
  if (!(await db.shares.get(opened.bookId))) return false
  const cur = await db.transactions.get(opened.id)
  const of = (t: Transaction) => canon('tx', { ...t, createdBy: undefined })
  return !cur || of(cur) !== of(opened)
}

/** 儲存編輯；期間被別人改過就不覆蓋，兩個版本都留著讓使用者選 */
export async function saveEdit(tx: Transaction, opened: Transaction): Promise<'saved' | 'conflict'> {
  return db.transaction('rw', db.transactions, db.shares, db.conflicts, async () => {
    if (await changedSince(opened)) {
      await db.conflicts.put({ id: tx.id, bookId: tx.bookId, mine: stamp(tx), at: Date.now() })
      return 'conflict'
    }
    await saveTx(tx)
    return 'saved'
  })
}

export const deleteTx = (id: string) => db.transactions.delete(id)

/**
 * 確認待確認交易。輸入實際金額時：外幣交易反推實際匯率；
 * 同幣別轉帳（信用卡自動扣款）兩端金額一起更新。
 */
export async function confirmTx(
  id: string,
  actualAmount?: number,
  opts: { originalDecimals?: number; accountDecimals?: number; sameCurrency?: boolean; toAmount?: number } = {},
): Promise<boolean> {
  const tx = await db.transactions.get(id)
  if (!tx) return false
  // 抓不到匯率時會先以 0 元待確認，沒填金額前不能確認
  const toAmount = opts.toAmount ?? (opts.sameCurrency ? undefined : tx.toAmount)
  if ((actualAmount ?? tx.amount) <= 0 || toAmount === 0) return false
  const patch: Partial<Transaction> = { status: 'confirmed', pendingReason: undefined, updatedAt: Date.now() }
  if (actualAmount !== undefined) {
    patch.amount = actualAmount
    if (tx.split) patch.split = resizeSplit(tx.amount, actualAmount, tx.split)
    if (tx.kind === 'transfer' && opts.sameCurrency) patch.toAmount = actualAmount
    else if (tx.kind === 'transfer' && opts.toAmount !== undefined) patch.toAmount = opts.toAmount
    if (tx.original?.amount && opts.originalDecimals !== undefined && opts.accountDecimals !== undefined) {
      const rate = actualAmount / 10 ** opts.accountDecimals / (tx.original.amount / 10 ** opts.originalDecimals)
      patch.original = { ...tx.original, rate, rateSource: '實際帳單', feeRate: 0 }
    }
  }
  await db.transactions.update(id, patch)
  return true
}

// ---- 帳本
export async function saveBook(b: Book) {
  await db.books.put(stamp(b))
}

export async function deleteBook(id: string) {
  // 直接刪會被當成「把大家的帳都刪掉」，要先離開或停止共用
  if (await db.shares.get(id)) throw new Error('共用帳本要先離開或停止共用')
  await db.transaction('rw', [db.books, db.accounts, db.categories, db.transactions, db.recurring, db.budgets, db.goals, db.members, db.settlements], async () => {
    await db.members.where('bookId').equals(id).delete()
    await db.settlements.where('bookId').equals(id).delete()
    await db.transactions.where('bookId').equals(id).delete()
    await db.goals.where('bookId').equals(id).delete()
    await db.accounts.where('bookId').equals(id).delete()
    await db.categories.where('bookId').equals(id).delete()
    await db.recurring.where('bookId').equals(id).delete()
    await db.budgets.where('bookId').equals(id).delete()
    await db.books.delete(id)
  })
}

// ---- 帳戶
export async function saveAccount(a: Account) {
  const prev = await db.accounts.get(a.id)
  const next = stamp(a)
  // 剛開啟自動扣款時記錄起始日，避免補出過去的扣款
  if (next.credit && next.credit.autopay !== 'off' && (!prev?.credit || prev.credit.autopay === 'off')) {
    next.credit = { ...next.credit, autopaySince: new Date().toLocaleDateString('sv') }
  }
  await db.accounts.put(next)
}

export async function accountTxCount(id: string) {
  return (await db.transactions.where('accountId').equals(id).count()) + (await db.transactions.where('toAccountId').equals(id).count())
}

export async function deleteAccount(id: string) {
  if (await accountTxCount(id)) {
    await db.accounts.update(id, { archived: true, updatedAt: Date.now() })
    return 'archived' as const
  }
  await db.accounts.delete(id)
  return 'deleted' as const
}

// ---- 分類
export async function saveCategory(c: Category) {
  await db.categories.put(stamp(c))
}

export async function countCategoryUsage(id: string) {
  const children = await db.categories.where('parentId').equals(id).toArray()
  const ids = [id, ...children.map((c) => c.id)]
  const txCount = await db.transactions.where('categoryId').anyOf(ids).count()
  const recCount = await db.recurring.filter((r) => !!r.template.categoryId && ids.includes(r.template.categoryId)).count()
  return { ids, childrenCount: children.length, usedCount: txCount + recCount }
}

export async function deleteCategory(id: string, options?: { migrateToId?: string; forceHide?: boolean }) {
  const { ids, usedCount } = await countCategoryUsage(id)
  if (options?.forceHide) {
    await db.categories.update(id, { hidden: true, updatedAt: Date.now() })
    return 'hidden' as const
  }
  if (usedCount > 0) {
    if (options?.migrateToId) {
      const targetId = options.migrateToId
      const now = Date.now()
      await db.transaction('rw', [db.transactions, db.recurring, db.categories], async () => {
        await db.transactions.where('categoryId').anyOf(ids).modify({ categoryId: targetId, updatedAt: now })
        await db.recurring
          .filter((r) => !!r.template.categoryId && ids.includes(r.template.categoryId))
          .modify((r) => {
            r.template.categoryId = targetId
            r.updatedAt = now
          })
        await db.categories.bulkDelete(ids)
      })
      return 'deleted' as const
    }
    await db.categories.update(id, { hidden: true, updatedAt: Date.now() })
    return 'hidden' as const
  }
  await db.categories.bulkDelete(ids)
  return 'deleted' as const
}

/**
 * 換到另一個大類底下（parentId），或變成大類（undefined）。
 * 只有兩層，所以還有子分類的大類不能變成子分類。
 */
export async function moveCategory(id: string, parentId?: string) {
  return db.transaction('rw', db.categories, async () => {
    const c = await db.categories.get(id)
    if (!c) return 'missing' as const
    if (c.parentId === parentId) return 'ok' as const
    const { parentId: _old, ...rest } = c
    if (parentId) {
      const p = await db.categories.get(parentId)
      if (!p || p.id === id || p.parentId || p.kind !== c.kind) return 'invalid' as const
      if (await db.categories.where('parentId').equals(id).count()) return 'has-children' as const
      const n = await db.categories.where('parentId').equals(parentId).count()
      await db.categories.put(stamp({ ...rest, parentId, color: p.color, sortOrder: n }))
    } else {
      const n = await db.categories.where('bookId').equals(c.bookId).filter((x) => x.kind === c.kind && !x.parentId).count()
      await db.categories.put(stamp({ ...rest, sortOrder: n }))
    }
    return 'ok' as const
  })
}

export async function reorder<T extends { id: string; sortOrder: number }>(table: 'categories' | 'accounts', items: T[]) {
  const now = Date.now()
  await db.transaction('rw', db.table(table), async () => {
    for (const [i, it] of items.entries()) await db.table(table).update(it.id, { sortOrder: i, updatedAt: now })
  })
}

// ---- 週期
export async function saveRecurring(r: Recurring) {
  await db.recurring.put(stamp(r))
}

export async function deleteRecurring(id: string) {
  await db.recurring.delete(id)
}

// ---- 預算
export async function saveBudget(b: Omit<Budget, 'id' | 'updatedAt'> & { id?: string }) {
  await db.budgets.put({ ...b, id: b.id ?? uid(), updatedAt: Date.now() })
}

export const deleteBudget = (id: string) => db.budgets.delete(id)

// ---- 存錢目標
export async function saveGoal(g: Goal) {
  await db.goals.put(stamp(g))
}

export const deleteGoal = (id: string) => db.goals.delete(id)

export async function accountBalance(id: string) {
  const a = await db.accounts.get(id)
  if (!a) return 0
  const txs = [...(await db.transactions.where('accountId').equals(id).toArray()), ...(await db.transactions.where('toAccountId').equals(id).toArray())]
  return balanceOf(id, a.initialBalance, txs)
}
