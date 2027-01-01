import { db } from '../db/schema'
import { createBook } from '../db/seed'
import type { useUi } from '../stores/ui'

/**
 * 通知自動記帳固定記到個人帳本：使用者指定的 → 目前的 → 第一本。
 * 絕不選共用帳本，否則停在共用帳本時，私人消費會被其他人看到。
 */
export async function autoBook(ui: Pick<ReturnType<typeof useUi>, 'autoBookId' | 'bookId'>): Promise<string> {
  const shared = new Set((await db.shares.toArray()).map((s) => s.bookId))
  const own = (await db.books.orderBy('sortOrder').toArray()).filter((b) => !shared.has(b.id))
  const pick = own.find((b) => b.id === ui.autoBookId) ?? own.find((b) => b.id === ui.bookId) ?? own[0]
  return (pick ?? (await createBook({ name: '日常', currency: 'TWD', icon: '🐹' }))).id
}
