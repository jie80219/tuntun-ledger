<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { db } from '../db/schema'
import type { Account, Category, Transaction } from '../db/types'
import { useBook } from '../composables/useBook'
import { useShare } from '../composables/useShare'
import { useUi } from '../stores/ui'
import { errorText, SyncError } from '../sync/api'
import { keepMine, keepTheirs, localChanges } from '../sync/engine'
import { createInvite, leaveShared, recoveryOf, removeMember } from '../sync/share'
import { syncNow } from '../sync/runner'
import { useLive } from '../composables/useLive'
import { formatMoney } from '../domain/money'
import TopBar from '../components/TopBar.vue'
import Sheet from '../components/Sheet.vue'

const ui = useUi()
const router = useRouter()
const { book, accountMap, categoryMap } = useBook()
const { share, active, conflicts, me, nameOf } = useShare()
const owner = computed(() => share.value?.role === 'owner')
const busy = ref(false)

const waiting = useLive(async () => {
  const s = await db.shares.get(ui.bookId)
  return s ? (await localChanges(db, s)).length : 0
}, 0, [() => ui.bookId])
const lastSync = computed(() => (share.value?.lastSyncAt ? new Date(share.value.lastSyncAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) : ''))
const status = computed(() => share.value?.error ?? (waiting.value ? `${waiting.value} 筆等待同步` : lastSync.value ? `已同步 · ${lastSync.value}` : '同步中…'))

async function act(fn: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  try {
    await fn()
  } catch (e) {
    ui.notify(e instanceof SyncError ? errorText(e) : (e as Error).message || errorText(e))
  } finally {
    busy.value = false
  }
}

// ---- 邀請
const invite = ref('')
const inviteText = computed(() => `一起用囤囤帳記「${book.value?.name}」：\n${location.href.split('#')[0]}#/join/${invite.value}\n\niPhone 請把這整段複製，在主畫面的囤囤帳「設定 → 共用記帳 → 加入」貼上。24 小時內有效，只能用一次。`)
const makeInvite = () => act(async () => void (invite.value = (await createInvite(ui.bookId)).code))
async function copy(text: string, done = '已複製') {
  try {
    await navigator.clipboard.writeText(text)
    ui.notify(done)
  } catch {
    ui.notify('無法複製，請長按文字選取')
  }
}
async function send() {
  if (!navigator.share) return copy(inviteText.value, '已複製邀請')
  try {
    await navigator.share({ text: inviteText.value })
  } catch {
    /* 使用者取消 */
  }
}

// ---- 名字
const editName = ref<string | null>(null)
async function saveName() {
  const name = editName.value?.trim()
  if (!name) return ui.notify('請輸入名字')
  await db.members.update(me.value!, { name, updatedAt: Date.now() })
  ui.setMyName(name)
  editName.value = null
}

// ---- 復原碼、移除、離開
const recovery = ref('')
const kick = ref<string | null>(null)
const leaving = ref(false)
const doKick = () => act(async () => {
  await removeMember(ui.bookId, kick.value!)
  kick.value = null
  ui.notify('已移除')
})
const doLeave = () => act(async () => {
  await leaveShared(ui.bookId)
  ui.notify('已停止共用，帳目留在這支手機')
  router.replace('/')
})

const describe = (t: Transaction | undefined, accs: Map<string, Account>, cats: Map<string, Category>) =>
  t ? `${t.date.slice(5)} ${cats.get(t.categoryId ?? '')?.name ?? accs.get(t.accountId)?.name ?? ''} ${formatMoney(t.amount, accs.get(t.accountId)?.currency ?? 'TWD')} ${t.note}` : '已刪除'
const current = useLive<Map<string, Transaction>>(
  async () => new Map((await db.transactions.bulkGet((await db.conflicts.where('bookId').equals(ui.bookId).primaryKeys()) as string[])).filter((t): t is Transaction => !!t).map((t) => [t.id, t])),
  new Map(),
  [() => ui.bookId],
)
</script>

<template>
  <main class="page no-nav">
    <TopBar title="共用設定" back />
    <section v-for="c in conflicts" :key="c.id" class="card">
      <b>同一筆兩個人都改過</b>
      <p class="small">目前帳上：{{ describe(current.get(c.id), accountMap, categoryMap) }}</p>
      <p class="small">你改的：{{ describe(c.mine, accountMap, categoryMap) }}</p>
      <div class="acts">
        <button class="btn" @click="keepTheirs(c)">用帳上的</button>
        <button class="btn ghost" @click="keepMine(c)">用我改的</button>
      </div>
    </section>

    <div v-if="!share" class="empty">這本帳本沒有共用</div>
    <template v-else>
      <button class="banner" :class="{ pending: share.error }" @click="syncNow">
        <span>{{ share.error ? '⚠️' : '🔄' }}</span><span class="grow">{{ status }}</span><span class="muted small">立即同步</span>
      </button>

      <div class="section-label">成員</div>
      <div class="list">
        <div v-for="m in active" :key="m.id" class="row">
          <span class="emoji">{{ m.role === 'owner' ? '👑' : '🙂' }}</span>
          <span class="grow">{{ m.name }}<div class="sub">{{ m.role === 'owner' ? '建立帳本的人' : '成員' }}</div></span>
          <button v-if="m.id === me" class="mini" @click="editName = m.name">改名</button>
          <button v-else-if="owner" class="mini" @click="kick = m.id">移除</button>
        </div>
      </div>
      <button v-if="owner" class="btn block" :disabled="busy" @click="makeInvite">＋ 邀請成員</button>

      <div class="section-label">換手機</div>
      <div class="list">
        <button class="row" @click="recovery = recoveryOf(share)"><span class="emoji">🔑</span><span class="grow">復原碼<div class="sub">手機遺失時，靠它拿回這本帳本</div></span><span class="chev">›</span></button>
      </div>
      <p class="help">這本帳本的內容會先加密再同步，中繼站看不到帳目。你的其他帳本不會上傳。每個成員都可以修改這本帳本裡的紀錄。</p>

      <button class="btn danger block" @click="leaving = true">{{ owner ? '停止共用' : '離開帳本' }}</button>
    </template>

    <Sheet v-if="invite" title="邀請成員" @close="invite = ''">
      <p class="help">把邀請傳給對方。24 小時內有效，只能用一次；再邀請下一位要重新產生。</p>
      <textarea class="code" rows="6" readonly :value="inviteText" aria-label="邀請內容" />
      <button class="btn block" @click="send">傳送邀請</button>
      <button class="btn ghost block gap" @click="copy(inviteText, '已複製邀請')">複製</button>
    </Sheet>
    <Sheet v-if="recovery" title="復原碼" @close="recovery = ''">
      <p class="help">請存到密碼管理程式或備忘錄。<b>不要傳給別人</b>，拿到的人可以用你的身分看到和修改這本帳本。</p>
      <textarea class="code" rows="4" readonly :value="recovery" aria-label="復原碼" />
      <button class="btn block" @click="copy(recovery)">複製</button>
    </Sheet>
    <Sheet v-if="editName !== null" title="你的名字" @close="editName = null">
      <div class="list"><div class="field"><input v-model="editName" maxlength="12" aria-label="你的名字" /></div></div>
      <button class="btn block" @click="saveName">儲存</button>
    </Sheet>
    <Sheet v-if="kick" :title="`移除${nameOf(kick)}？`" @close="kick = null">
      <p class="help">之後的變更對方看不到，但已經同步到對方手機的帳目收不回來。</p>
      <button class="btn danger block" :disabled="busy" @click="doKick">移除</button>
    </Sheet>
    <Sheet v-if="leaving" :title="owner ? '停止共用？' : '離開帳本？'" @close="leaving = false">
      <p class="help">{{ owner ? '所有成員都會停止同步，雲端資料會刪除，每個人的手機各留一份目前的帳目。' : '之後不會再同步。你記的帳會留在共用帳本裡，這支手機也留一份目前的帳目。' }}</p>
      <button class="btn danger block" :disabled="busy" @click="doLeave">{{ owner ? '停止共用' : '離開' }}</button>
    </Sheet>
  </main>
</template>

<style scoped>
.card p { margin: 6px 0 0; }
.acts { display: flex; gap: 8px; margin-top: 10px; }
.mini { border: 0; background: var(--surface-2); padding: 6px 12px; border-radius: 8px; color: var(--muted); font: inherit; font-size: 0.8125rem; }
.code { width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); color: inherit; font: inherit; font-size: 0.8125rem; padding: 10px 12px; margin-bottom: 10px; word-break: break-all; }
.gap { margin-top: 8px; }
</style>
