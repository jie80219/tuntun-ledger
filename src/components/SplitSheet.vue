<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Member, Split } from '../db/types'
import { equalShares, isEqualSplit } from '../domain/debts'
import { formatMoney, toMajor, toMinor } from '../domain/money'
import { evaluate } from '../domain/calc'
import Sheet from './Sheet.vue'

const props = defineProps<{ amount: number; currency: string; members: Member[]; me?: string; split?: Split }>()
const emit = defineEmits<{ close: []; save: [split: Split | undefined] }>()

const ids = props.members.map((m) => m.id)
const payer = ref(props.split?.payerId ?? props.me ?? ids[0])
const equal = ref(!props.split || isEqualSplit(props.amount, props.split))
const picked = ref(new Set(props.split?.shares.map((s) => s.memberId) ?? ids))
const custom = ref<Record<string, string>>(
  Object.fromEntries((props.split?.shares ?? equalShares(props.amount, ids, payer.value)).map((s) => [s.memberId, String(toMajor(s.amount, props.currency))])),
)
const label = (m: Member) => (m.id === props.me ? `我（${m.name}）` : m.name)

const shares = computed(() =>
  equal.value
    ? equalShares(props.amount, ids.filter((i) => picked.value.has(i)), payer.value)
    : ids.map((memberId) => ({ memberId, amount: toMinor(Math.max(0, evaluate(custom.value[memberId] ?? '')), props.currency) })).filter((s) => s.amount > 0),
)
const shareOf = (id: string) => shares.value.find((s) => s.memberId === id)?.amount ?? 0
const left = computed(() => props.amount - shares.value.reduce((s, x) => s + x.amount, 0))

function toggle(id: string) {
  const s = new Set(picked.value)
  if (!s.delete(id)) s.add(id)
  if (s.size) picked.value = s
}
</script>

<template>
  <Sheet title="拆帳" @close="emit('close')">
    <div class="list">
      <div class="field">
        <label>誰付的</label>
        <select v-model="payer" aria-label="誰付的">
          <option v-for="m in members" :key="m.id" :value="m.id">{{ label(m) }}</option>
        </select>
      </div>
    </div>
    <div class="seg mode">
      <button :class="{ on: equal }" @click="equal = true">均分</button>
      <button :class="{ on: !equal }" @click="equal = false">自訂金額</button>
    </div>
    <div class="list">
      <label v-for="m in members" :key="m.id" class="field">
        <span class="grow">{{ label(m) }}</span>
        <template v-if="equal">
          <span class="num muted">{{ formatMoney(shareOf(m.id), currency) }}</span>
          <input type="checkbox" :checked="picked.has(m.id)" :aria-label="`${m.name}要分擔`" @click.prevent="toggle(m.id)" />
        </template>
        <input v-else v-model="custom[m.id]" class="amt" inputmode="decimal" placeholder="0" :aria-label="`${m.name}分擔的金額`" />
      </label>
    </div>
    <p v-if="left" class="help expense">{{ left > 0 ? `還差 ${formatMoney(left, currency)}` : `多了 ${formatMoney(-left, currency)}` }}，加起來要等於 {{ formatMoney(amount, currency) }}</p>
    <button class="btn block" :disabled="!!left" @click="emit('save', { payerId: payer, shares })">確定</button>
    <button class="btn ghost block none" @click="emit('save', undefined)">這筆不拆帳</button>
  </Sheet>
</template>

<style scoped>
.mode { margin-bottom: 12px; }
.field .amt { flex: none; width: 110px; text-align: right; }
.none { margin-top: 8px; }
</style>
