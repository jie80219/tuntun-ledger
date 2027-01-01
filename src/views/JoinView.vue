<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useInstall } from '../composables/useInstall'
import { useUi } from '../stores/ui'
import { errorText, SyncError } from '../sync/api'
import { codeKind, createShared, joinShared } from '../sync/share'
import { CURRENCIES } from '../domain/money'
import TopBar from '../components/TopBar.vue'

// 建立或加入共用帳本；邀請連結也會打開這頁
const route = useRoute()
const router = useRouter()
const ui = useUi()
const { ios, standalone } = useInstall()

const mode = ref<'new' | 'join'>(route.params.code || route.query.join !== undefined ? 'join' : 'new')
const myName = ref(ui.myName)
const bookName = ref('我們家')
const currency = ref('TWD')
const code = ref(String(route.params.code ?? ''))
const busy = ref(false)
// 代碼不留在網址和瀏覽紀錄裡
if (route.params.code) window.history.replaceState(window.history.state, '', `${location.href.split('#')[0]}#/join`)
// iPhone 從 LINE 點連結會開在瀏覽器，和主畫面版的資料是分開的
const wrongPlace = computed(() => ios && !standalone)
const recovering = computed(() => codeKind(code.value) === 'recovery')

async function copyCode() {
  try {
    await navigator.clipboard.writeText(code.value)
    ui.notify('已複製，到主畫面的囤囤帳貼上')
  } catch {
    ui.notify('無法複製，請長按文字選取')
  }
}

async function submit() {
  const name = myName.value.trim()
  if (!name && !recovering.value) return ui.notify('請輸入你的名字')
  if (mode.value === 'new' && !bookName.value.trim()) return ui.notify('請輸入帳本名稱')
  if (mode.value === 'join' && !codeKind(code.value)) return ui.notify('請貼上完整的邀請或復原碼')
  busy.value = true
  try {
    const id = mode.value === 'new' ? await createShared({ name: bookName.value.trim(), icon: '🏠', currency: currency.value, myName: name }) : await joinShared(code.value, name)
    if (name) ui.setMyName(name)
    // 通知仍然固定記到原本的個人帳本
    if (!ui.autoBookId) ui.setAutoBook(ui.bookId)
    ui.setBook(id)
    ui.notify(mode.value === 'new' ? '已建立，接著邀請成員' : '已加入共用帳本')
    router.replace(mode.value === 'new' ? '/share' : '/')
  } catch (e) {
    ui.notify(e instanceof SyncError ? errorText(e) : (e as Error).message || errorText(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="page no-nav">
    <TopBar title="共用記帳" back />
    <div class="seg tabs">
      <button :class="{ on: mode === 'new' }" @click="mode = 'new'">建立</button>
      <button :class="{ on: mode === 'join' }" @click="mode = 'join'">加入</button>
    </div>

    <template v-if="mode === 'join' && wrongPlace">
      <div class="banner pending"><span>📲</span><span class="grow">你現在開在瀏覽器裡，和主畫面的囤囤帳資料是分開的。請從主畫面打開，到「設定 → 共用記帳 → 加入」貼上邀請。</span></div>
      <button v-if="code" class="btn block" @click="copyCode">複製邀請碼</button>
      <p class="help gap">還沒加到主畫面？點瀏覽器的分享按鈕 →「加入主畫面」。</p>
    </template>

    <div class="list">
      <template v-if="mode === 'new'">
        <div class="field"><label>帳本名稱</label><input v-model="bookName" maxlength="20" aria-label="帳本名稱" /></div>
        <div class="field">
          <label>幣別</label>
          <select v-model="currency" aria-label="幣別"><option v-for="c in CURRENCIES" :key="c.code" :value="c.code">{{ c.code }} {{ c.name }}</option></select>
        </div>
      </template>
      <div v-else class="field"><textarea v-model="code" rows="4" placeholder="貼上對方傳來的邀請，或你的復原碼" aria-label="邀請碼" /></div>
      <div v-if="!recovering" class="field"><label>你的名字</label><input v-model="myName" maxlength="12" placeholder="讓對方認得你" aria-label="你的名字" /></div>
    </div>
    <button class="btn block" :disabled="busy" @click="submit">{{ busy ? '處理中…' : mode === 'new' ? '建立共用帳本' : '加入' }}</button>

    <p class="help gap">共用帳本的內容會先在手機上加密，再經過雲端同步給成員。你原本的個人帳本不會上傳，自動記帳也只會記到個人帳本。</p>
  </main>
</template>

<style scoped>
.tabs { margin-bottom: 12px; }
.gap { margin-top: 14px; }
</style>
