<script setup lang="ts">
import { ref } from 'vue'
import TopBar from '../../../src/components/TopBar.vue'
import { get, post, upload } from '../api'
import { accountName, message, state, sync } from '../store'
import { KIND } from '../format'

type Class = 'new' | 'match' | 'duplicate' | 'review' | 'error'
interface Row { line: number; class: Class; reason: string; row: { merchant?: string; amount_minor?: number; currency?: string; account_id?: string; kind?: keyof typeof KIND; occurred_at?: string } }
const LABEL: Record<Class, string> = { new: '新增', match: '配對', duplicate: '重複', review: '待確認', error: '錯誤' }
const CLASSES = Object.keys(LABEL) as Class[]
const preview = ref<{ import_id: string; counts: Record<Class, number> } | null>(null)
const done = ref<Record<Class, number> | null>(null)
const rows = ref<Row[]>([])
const more = ref(false)
const show = ref<Class | ''>('')
const error = ref('')
const busy = ref(false)
// 同一次預覽固定用同一把鍵，斷線後再按一次會接續，不會重複寫入
let key = ''

async function run(job: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await job()
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
async function load(next = false) {
  const q = new URLSearchParams({ after: String(next ? rows.value.at(-1)?.line ?? 0 : 0) })
  if (show.value) q.set('class', show.value)
  const r = await get<Row[]>(`/imports/${preview.value!.import_id}/rows?${q}`)
  rows.value = next ? [...rows.value, ...r] : r
  more.value = r.length === 100
}
function choose(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  preview.value = done.value = null
  rows.value = []
  show.value = ''
  if (file.size > 5 * 1024 * 1024) return (error.value = '檔案不可超過 5 MB')
  run(async () => {
    preview.value = await upload('/imports/preview', file)
    key = crypto.randomUUID()
    await load()
  })
}
const filter = (c: Class | '') => {
  show.value = c
  run(() => load())
}
const commit = () =>
  run(async () => {
    const r = await post<{ counts: Record<Class, number> }>('/imports/commit', { import_id: preview.value!.import_id }, key)
    done.value = r.counts
    preview.value = null
    await sync(true)
  })
const writes = (c: Record<Class, number>) => c.new + c.match + c.review
</script>

<template>
  <main class="page no-nav">
    <TopBar title="匯入明細" back />
    <div v-if="done" class="card">
      <b>匯入完成</b>
      <p class="small">新增 {{ done.new }} 筆、配對 {{ done.match }} 筆、待確認 {{ done.review }} 筆；略過重複 {{ done.duplicate }} 筆、錯誤 {{ done.error }} 筆。</p>
      <RouterLink v-if="done.review" to="/reviews" class="btn block" style="display: block; text-align: center">處理待確認</RouterLink>
    </div>
    <label class="btn block" style="display: block; text-align: center" :class="{ ghost: preview }">
      {{ busy && !preview ? '讀取中…' : preview ? '改選其他檔案' : '選擇 CSV 檔案' }}
      <input type="file" accept=".csv,text/csv" hidden :disabled="busy" @change="choose" />
    </label>
    <p v-if="!preview && !done" class="help" style="margin-top: 10px">格式需與範例相同，UTF-8 編碼，5 MB 以內。選擇後會先預覽，確認前不會寫入。</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <template v-if="preview">
      <div class="chips">
        <button :class="{ on: show === '' }" @click="filter('')">全部</button>
        <button v-for="c in CLASSES" :key="c" :class="{ on: show === c }" :disabled="!preview.counts[c]" @click="filter(c)">{{ LABEL[c] }} {{ preview.counts[c] }}</button>
      </div>
      <div class="list">
        <div v-for="r in rows" :key="r.line" class="row">
          <span class="grow">{{ r.row.merchant || (r.row.kind && KIND[r.row.kind]) || '（無商家）' }}<span class="badge" :class="{ pending: r.class === 'review' || r.class === 'error' }">{{ LABEL[r.class] }}</span>
            <div class="sub">第 {{ r.line }} 列 · {{ r.row.occurred_at?.slice(0, 10) }} · {{ accountName(r.row.account_id) || r.row.account_id }}</div>
            <div class="small" :class="r.class === 'error' ? 'expense' : 'muted'">{{ r.reason }}</div>
          </span>
          <span class="num">{{ r.row.amount_minor?.toLocaleString() ?? '–' }}</span>
        </div>
      </div>
      <button v-if="more" class="btn ghost block" :disabled="busy" @click="run(() => load(true))">載入更多</button>
      <p v-if="preview.counts.error" class="help" style="margin-top: 12px">{{ preview.counts.error }} 筆錯誤不會寫入，修正檔案後可以重新匯入。</p>
      <button class="btn block" style="margin-top: 12px" :disabled="busy || !writes(preview.counts) || !state.online" @click="commit">{{ busy ? '處理中…' : writes(preview.counts) ? `確認寫入 ${writes(preview.counts)} 筆` : '沒有需要寫入的明細' }}</button>
    </template>
  </main>
</template>
