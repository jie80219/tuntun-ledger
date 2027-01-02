<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { login, message, start, state } from './store'

const secret = ref('')
const error = ref('')
const busy = ref(false)
async function submit() {
  busy.value = true
  error.value = ''
  try {
    await login(secret.value.trim())
    secret.value = ''
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
onMounted(start)
const TABS = [['/', '🏠', '總覽'], ['/transactions', '🧾', '交易'], ['/accounts', '👛', '帳戶'], ['/settings', '⚙️', '設定']]
</script>

<template>
  <main v-if="state.session === 'out'" class="page no-nav">
    <header class="topbar"><h1>囤囤自動帳</h1></header>
    <form @submit.prevent="submit">
      <div class="list"><div class="field"><label for="secret">登入金鑰</label><input id="secret" v-model="secret" type="password" autocomplete="current-password" required /></div></div>
      <p v-if="state.queue.length" class="help">有 {{ state.queue.length }} 筆待同步，登入後會自動送出。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy">{{ busy ? '登入中…' : '登入' }}</button>
    </form>
  </main>
  <template v-else-if="state.session === 'in'">
    <RouterView />
    <nav v-if="!$route.meta.sub" class="tabs">
      <RouterLink v-for="[to, icon, label] in TABS" :key="to" :to="to" active-class="" exact-active-class="on"><span>{{ icon }}</span>{{ label }}</RouterLink>
    </nav>
  </template>
  <div v-if="state.toast" class="toast" role="status">{{ state.toast }}</div>
</template>
