<script lang="ts">
import { ref } from 'vue'
import type { ImportResult } from '../io/notifyImport'

// 放在元件外：補完一筆返回時，其餘待補的還在
const todo = ref<ImportResult[]>([])
const hint = ref('')
</script>

<script setup lang="ts">
import { watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { importNotification, splitNotifications } from '../io/notifyImport'
import { useUi } from '../stores/ui'
import TopBar from '../components/TopBar.vue'

// 捷徑的入口：把通知文字直接記帳後回首頁，只有資料不足時才需要使用者補
const route = useRoute()
const router = useRouter()
const ui = useUi()

function fix(r: ImportResult) {
  todo.value = todo.value.filter((x) => x !== r)
  router.push(editLink(r.text))
}

const editLink = (text: string) => ({ path: '/add', query: { text, account: hint.value || undefined } })

async function run(text: string, account: string) {
  hint.value = account
  todo.value = []
  const results: ImportResult[] = []
  for (const t of splitNotifications(text)) {
    try {
      results.push(await importNotification(t, ui.bookId, account))
    } catch (e) {
      console.error('[auto]', e)
      results.push({ status: 'incomplete', message: '記帳失敗，請手動補上', text: t })
    }
  }
  if (route.path !== '/auto') return
  const missing = results.filter((r) => r.status === 'incomplete')
  if (results.length === 1) {
    ui.notify(results[0].message)
    await router.replace('/')
    // 首頁留在底下，補完儲存才有地方返回
    if (missing.length) await router.push(editLink(results[0].text))
    return
  }
  const saved = results.filter((r) => r.status === 'saved').length
  ui.notify(results.length ? `已記 ${saved} 筆，略過 ${results.length - saved - missing.length} 筆` : '沒有收到通知文字')
  if (!missing.length) return router.replace('/')
  todo.value = missing
  // 拿掉網址裡的通知，返回這頁時才不會重新匯入
  return router.replace('/auto')
}

watch(
  () => route.fullPath,
  () => {
    if (route.path !== '/auto') return
    if (route.query.text) return run(String(route.query.text), String(route.query.account ?? ''))
    if (!todo.value.length) router.replace('/')
  },
  { immediate: true },
)
</script>

<template>
  <main class="page no-nav">
    <TopBar title="自動記帳" back />
    <div v-if="!todo.length" class="empty">記帳中…</div>
    <section v-for="(r, i) in todo" :key="i" class="card">
      <b>{{ r.message }}</b>
      <p class="small muted">{{ r.text }}</p>
      <button class="link" @click="fix(r)">補上這筆</button>
    </section>
  </main>
</template>
