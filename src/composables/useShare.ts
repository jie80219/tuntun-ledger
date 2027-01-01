import { computed } from 'vue'
import { db } from '../db/schema'
import type { Conflict, Member, Settlement, Share, Transaction } from '../db/types'
import { netBalances, whoOwesWhom } from '../domain/debts'
import { useUi } from '../stores/ui'
import { useLive } from './useLive'

/** 目前帳本的共用狀態；一般帳本的 share 是 undefined */
export function useShare() {
  const ui = useUi()
  const deps = [() => ui.bookId]
  const share = useLive<Share | undefined>(() => db.shares.get(ui.bookId), undefined, deps)
  const members = useLive<Member[]>(() => db.members.where('bookId').equals(ui.bookId).toArray(), [], deps)
  const settlements = useLive<Settlement[]>(() => db.settlements.where('bookId').equals(ui.bookId).toArray(), [], deps)
  const conflicts = useLive<Conflict[]>(() => db.conflicts.where('bookId').equals(ui.bookId).toArray(), [], deps)
  const splitTxs = useLive<Transaction[]>(() => db.transactions.where('bookId').equals(ui.bookId).filter((t) => !!t.split).toArray(), [], deps)
  const me = computed(() => share.value?.memberId)
  const active = computed(() => members.value.filter((m) => m.active))
  const nameOf = (id?: string) => (id && id === me.value ? '我' : members.value.find((m) => m.id === id)?.name ?? '成員')
  const debts = computed(() => whoOwesWhom(netBalances(splitTxs.value, settlements.value)))
  return { share, members, active, settlements, conflicts, me, nameOf, debts }
}
