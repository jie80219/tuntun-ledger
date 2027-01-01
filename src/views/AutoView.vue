<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { addTodo, getTodos, importNotification, removeTodo, splitNotifications, type AutoTodo, type ImportResult } from '../io/notifyImport'
import { autoBook } from '../io/autoBook'
import { useLive } from '../composables/useLive'
import { useUi } from '../stores/ui'
import TopBar from '../components/TopBar.vue'

// 捷徑的入口：把通知文字直接記帳後回首頁，只有資料不足時才需要使用者補
const route = useRoute()
const router = useRouter()
const ui = useUi()
const todos = useLive<AutoTodo[]>(() => getTodos(ui.bookId), [], [() => ui.bookId])
const busy = ref(false)

const editLink = (t: AutoTodo) => ({ path: '/add', query: { text: t.text, account: t.hint || undefined, todo: t.id } })

async function run(text: string, hint: string) {
  busy.value = true
  // 固定記到個人帳本，不管現在停在哪一本
  const target = await autoBook(ui)
  if (target !== ui.bookId) ui.setBook(target)
  const results: ImportResult[] = []
  const added: AutoTodo[] = []
  for (const t of splitNotifications(text)) {
    let r: ImportResult
    try {
      r = await importNotification(t, ui.bookId, hint)
    } catch (e) {
      console.error('[auto]', e)
      r = { status: 'incomplete', message: '記帳失敗，請手動補上', text: t }
    }
    results.push(r)
    if (r.status === 'incomplete') added.push(await addTodo(ui.bookId, r, hint))
  }
  busy.value = false
  // 有通知進來代表已經設定好了
  if (results.length) ui.setAutoSetup('done')
  if (route.path !== '/auto') return
  const saved = results.filter((r) => r.status === 'saved').length
  ui.notify(
    results.length === 1 ? results[0].message
    : results.length ? [`已記 ${saved} 筆`, results.length - saved - added.length && `略過 ${results.length - saved - added.length} 筆`, added.length && `${added.length} 則待補`].filter(Boolean).join('，')
    : '沒有收到通知文字',
  )
  // 首頁留在底下，補完儲存才有地方返回；也避免返回時重新匯入網址裡的通知
  await router.replace('/')
  if (added.length === 1) await router.push(editLink(added[0]))
  else if (added.length) await router.push('/auto')
}

watch(
  () => route.fullPath,
  () => {
    if (route.path === '/auto' && route.query.text !== undefined) run(String(route.query.text ?? ''), String(route.query.account ?? ''))
  },
  { immediate: true },
)
</script>

<template>
  <main class="page no-nav">
    <TopBar title="待補的通知" back />
    <div v-if="busy" class="empty">記帳中…</div>
    <div v-else-if="!todos.length" class="empty">沒有待補的通知</div>
    <section v-for="t in todos" v-else :key="t.id" class="card">
      <b>{{ t.message }}</b>
      <p class="small muted">{{ t.text }}</p>
      <div class="acts">
        <RouterLink class="btn" :to="editLink(t)">補上這筆</RouterLink>
        <button class="btn ghost" @click="removeTodo(ui.bookId, t.id)">不用記</button>
      </div>
    </section>
  </main>
</template>

<style scoped>
p { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 12px; }
.acts { display: flex; gap: 8px; }
.acts .btn { flex: 1; text-align: center; text-decoration: none; }
</style>
