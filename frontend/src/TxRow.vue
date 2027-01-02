<script setup lang="ts">
import { computed } from 'vue'
import type { Txn } from './api'
import { accountName, categoryName } from './store'
import { KIND, amount } from './format'
const props = defineProps<{ t: Txn }>()
const title = computed(() => props.t.merchant || (props.t.counter_account_id ? KIND[props.t.kind] : categoryName(props.t.category_id) || KIND[props.t.kind]))
const sub = computed(() => {
  const t = props.t
  const where = t.counter_account_id ? `${accountName(t.account_id)} → ${accountName(t.counter_account_id)}` : accountName(t.account_id)
  return [t.trade_date, where, t.merchant && categoryName(t.category_id)].filter(Boolean).join(' · ')
})
</script>

<template>
  <span class="grow">
    {{ title }}<span v-if="t.status === 'pending'" class="badge pending">待入帳</span><span v-if="t.reviews" class="badge pending">待確認</span
    ><span v-if="t.reversed_by" class="badge">已沖銷</span><span v-else-if="t.kind === 'reversal' || t.kind === 'reclass'" class="badge">{{ KIND[t.kind] }}</span>
    <div class="sub">{{ sub }}</div>
  </span>
  <span class="num">{{ amount(t) }}</span>
</template>
