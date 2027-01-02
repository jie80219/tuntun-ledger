<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import Sheet from '../../../src/components/Sheet.vue'
import { exportUrl, get, post } from '../api'
import { logout, message, notify, state, sync } from '../store'
import { nowLocal, parseTwd, rfc3339, showTime } from '../format'
import SyncBanner from '../SyncBanner.vue'

interface Device { id: string; name: string; last_used_at: string | null; revoked_at: string | null }
interface Status { last_event_at: string | null; last_import_at: string | null; unbalanced: number; open_reviews: number; devices: Device[] }
const s = ref<Status | null>(null)
const sheet = ref<'device' | 'token' | 'revoke' | 'simulate' | 'logout' | null>(null)
const error = ref('')
const busy = ref(false)
const name = ref('')
const token = ref('')
const target = ref<Device | null>(null)
const sim = reactive({ amount: '185', merchant: '示範餐廳', account: '', at: '' })
const cards = computed(() => state.accounts.filter((a) => a.type === 'card'))
const devices = computed(() => s.value?.devices.filter((d) => !d.revoked_at) ?? [])
watch(() => state.revision, async () => {
  try {
    s.value = await get<Status>('/sync/status')
  } catch { /* 離線提示由 SyncBanner 顯示 */ }
}, { immediate: true })

function open(n: typeof sheet.value) {
  error.value = ''
  sheet.value = n
  if (n === 'simulate') Object.assign(sim, { account: cards.value[0]?.id ?? '', at: nowLocal() })
}
async function run(job: () => Promise<unknown>, done = '') {
  busy.value = true
  error.value = ''
  try {
    sheet.value = ((await job()) as typeof sheet.value) ?? null
    if (done) notify(done)
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
const addDevice = () =>
  run(async () => {
    token.value = (await post<{ token: string }>('/devices', { name: name.value.trim() })).token
    name.value = ''
    await sync(true)
    return 'token'
  })
const revoke = () =>
  run(async () => {
    await post(`/devices/${target.value!.id}/revoke`)
    await sync(true)
  }, '已撤銷')
const simulate = () =>
  run(async () => {
    const n = parseTwd(sim.amount)
    await post('/events', {
      source: 'shortcut', external_id: `sim-${crypto.randomUUID()}`, account_id: sim.account, kind: 'card_purchase', currency: 'TWD',
      occurred_at: rfc3339(sim.at), merchant: sim.merchant, status: 'pending', ...(n ? { amount_minor: n } : {}),
    })
    await sync(true)
  }, '已送出模擬事件')
</script>

<template>
  <main class="page">
    <header class="topbar"><h1>設定</h1></header>
    <SyncBanner />
    <div class="section-label">同步狀態</div>
    <div class="list">
      <div class="row"><span class="grow">伺服器</span><span :class="state.online ? 'income' : 'expense'">{{ state.online ? '已連線' : '離線' }}</span></div>
      <div class="row"><span class="grow">待同步</span><span class="num">{{ state.queue.length }} 筆</span></div>
      <div class="row"><span class="grow">最近收到捷徑</span><span class="muted">{{ s?.last_event_at ? showTime(s.last_event_at) : '沒有紀錄' }}</span></div>
      <div class="row"><span class="grow">最近匯入</span><span class="muted">{{ s?.last_import_at ? showTime(s.last_import_at) : '沒有紀錄' }}</span></div>
      <div class="row"><span class="grow">借貸平衡檢查</span><span v-if="s" :class="s.unbalanced ? 'expense' : 'income'">{{ s.unbalanced ? `${s.unbalanced} 筆異常` : '正常' }}</span></div>
    </div>
    <div class="section-label">資料</div>
    <div class="list">
      <RouterLink to="/import" class="row"><span class="grow">匯入明細</span><span class="chev">›</span></RouterLink>
      <a :href="exportUrl" download class="row"><span class="grow">匯出交易 CSV</span><span class="chev">›</span></a>
    </div>
    <div class="section-label">捷徑裝置</div>
    <div class="list">
      <div v-for="d in devices" :key="d.id" class="row"><span class="grow">{{ d.name }}<div class="sub">{{ d.last_used_at ? `最近使用 ${showTime(d.last_used_at)}` : '尚未使用' }}</div></span><button class="btn danger" @click="target = d; open('revoke')">撤銷</button></div>
      <button class="row" @click="open('device')"><span class="grow">新增裝置權杖</span><span class="chev">›</span></button>
      <button v-if="state.simulator" class="row" @click="open('simulate')"><span class="grow">送出模擬捷徑<div class="sub">開發模式，只用測試資料</div></span><span class="chev">›</span></button>
    </div>
    <button class="btn danger block" style="margin-top: 16px" @click="open('logout')">登出</button>

    <Sheet v-if="sheet === 'device'" title="新增裝置權杖" @close="sheet = null">
      <form @submit.prevent="addDevice">
        <div class="field"><label for="s-name">裝置名稱</label><input id="s-name" v-model="name" maxlength="50" placeholder="我的 iPhone" required /></div>
        <p class="small muted">權杖只能送出待核對的交易，不能讀取帳務，可以隨時撤銷。</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="btn block" :disabled="busy">建立</button>
      </form>
    </Sheet>
    <Sheet v-if="sheet === 'token'" title="請立即複製權杖" @close="sheet = null; token = ''">
      <pre class="token">{{ token }}</pre>
      <p class="small muted">關閉後就無法再次查看。遺失時請撤銷並重新建立。</p>
      <button class="btn block" @click="sheet = null; token = ''">我已複製</button>
    </Sheet>
    <Sheet v-if="sheet === 'revoke'" :title="`撤銷「${target?.name}」？`" @close="sheet = null">
      <p class="small muted">這台裝置會立刻無法送出交易。已收到的資料會保留。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="revoke">撤銷</button>
    </Sheet>
    <Sheet v-if="sheet === 'simulate'" title="模擬捷徑刷卡" @close="sheet = null">
      <form @submit.prevent="simulate">
        <div class="field"><label for="m-acc">信用卡</label><select id="m-acc" v-model="sim.account"><option v-for="a in cards" :key="a.id" :value="a.id">{{ a.name }}</option></select></div>
        <div class="field"><label for="m-amt">金額</label><input id="m-amt" v-model="sim.amount" inputmode="numeric" placeholder="留空可測試缺欄" /></div>
        <div class="field"><label for="m-shop">商家</label><input id="m-shop" v-model="sim.merchant" /></div>
        <div class="field"><label for="m-at">時間</label><input id="m-at" v-model="sim.at" type="datetime-local" required /></div>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="btn block" :disabled="busy || !sim.account">送出</button>
      </form>
    </Sheet>
    <Sheet v-if="sheet === 'logout'" title="登出？" @close="sheet = null">
      <p v-if="state.queue.length" class="error">還有 {{ state.queue.length }} 筆沒有同步，登出會永久刪除這些紀錄。</p>
      <p v-else class="small muted">會清除這台裝置上的暫存資料，伺服器上的帳不受影響。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="btn block" :disabled="busy" @click="run(logout)">登出</button>
    </Sheet>
  </main>
</template>
