<script setup lang="ts">
import { computed, ref } from 'vue'
import { getMeta } from '../db/schema'
import { useInstall } from '../composables/useInstall'
import { useLive } from '../composables/useLive'
import { useUi } from '../stores/ui'
import { addDays, today } from '../domain/dates'
import { BACKUP_SNOOZE_DAYS, pickTip } from '../domain/tips'
import Sheet from './Sheet.vue'

const props = defineProps<{ txCount: number }>()
const ui = useUi()
const { ios, line, inApp, standalone, deferred, install } = useInstall()
// undefined = 還沒讀到，避免已備份的人先閃一下提示
const lastBackup = useLive<string | null | undefined>(() => getMeta<string | null>('lastBackupAt', null), undefined)

const tip = computed(() =>
  lastBackup.value === undefined
    ? null
    : pickTip({
        txCount: props.txCount,
        standalone,
        ios,
        inApp,
        canPrompt: !!deferred.value,
        lastBackup: lastBackup.value?.slice(0, 10) ?? null,
        today: today(),
        inAppDismissed: ui.inAppDismissed,
        installDismissed: ui.installDismissed,
        backupSnoozedUntil: ui.backupSnoozedUntil,
        autoSetup: ui.autoSetup,
      }),
)
const showSteps = ref(false)
// LINE 看到這個參數會改用系統瀏覽器開啟
const externalUrl = `${location.origin}${location.pathname}?openExternalBrowser=1#/`
</script>

<template>
  <div v-if="tip === 'inapp'" class="banner">
    <span>🌐</span>
    <span class="grow">
      這是 App 內建的瀏覽器，記的帳可能不會留下來。
      <a v-if="line" :href="externalUrl"><b>改用瀏覽器開啟</b></a>
      <template v-else>請從選單選「在瀏覽器開啟」。</template>
    </span>
    <button class="x" aria-label="不再提示" @click="ui.dismissInApp()">✕</button>
  </div>

  <div v-else-if="tip === 'install-ios'" class="banner">
    <button class="tip" @click="showSteps = true">
      <span>📲</span>
      <span class="grow">{{ txCount ? '加到主畫面，資料比較不會被 Safari 清掉' : '開始記帳前，先把囤囤帳加到主畫面' }}</span>
      <b class="go">看步驟</b>
    </button>
    <button class="x" aria-label="不再提示" @click="ui.dismissInstall()">✕</button>
  </div>

  <div v-else-if="tip === 'install'" class="banner">
    <button class="tip" @click="install">
      <span>📲</span><span class="grow">加到主畫面，下次一點就能記</span><b class="go">安裝</b>
    </button>
    <button class="x" aria-label="不再提示" @click="ui.dismissInstall()">✕</button>
  </div>

  <div v-else-if="tip === 'backup'" class="banner">
    <RouterLink to="/settings/data" class="tip">
      <span>💾</span>
      <span class="grow">{{ lastBackup ? '超過 30 天沒備份了' : `已經記了 ${txCount} 筆，還沒備份過` }}</span>
      <b class="go">去備份</b>
    </RouterLink>
    <button class="x" aria-label="過幾天再提醒" @click="ui.snoozeBackup(addDays(today(), BACKUP_SNOOZE_DAYS))">✕</button>
  </div>

  <div v-else-if="tip === 'auto'" class="banner">
    <RouterLink to="/settings/auto" class="tip">
      <span>⚡️</span><span class="grow">刷卡、轉帳的通知可以自動記帳</span><b class="go">去設定</b>
    </RouterLink>
    <button class="x" aria-label="不再提示" @click="ui.setAutoSetup('dismissed')">✕</button>
  </div>

  <Sheet v-if="showSteps" title="加到主畫面" @close="showSteps = false">
    <p v-if="txCount" class="note">
      <b>先備份再搬。</b>Safari 和主畫面版的資料是分開的，加到主畫面後會是空的帳本：
    </p>
    <p v-else class="note">Safari 和主畫面版的資料是分開的，先加好再開始記，就不用搬資料。</p>
    <ol>
      <li v-if="txCount">到 <RouterLink to="/settings/data">設定 → 資料</RouterLink> 下載備份檔。</li>
      <li>點瀏覽器的分享按鈕，選「加入主畫面」。</li>
      <li>之後都從主畫面的囤囤帳開啟。</li>
      <li v-if="txCount">在主畫面版的「設定 → 資料」選剛才的備份檔，按「覆蓋」還原。</li>
    </ol>
    <button class="btn block" @click="showSteps = false">知道了</button>
  </Sheet>
</template>

<style scoped>
.tip { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; border: 0; padding: 0; background: transparent; color: inherit; text-align: left; font-size: 0.875rem; }
.go { color: var(--accent); white-space: nowrap; }
.x { border: 0; background: transparent; color: var(--muted); padding: 6px; margin: -6px; }
.note { margin: 0 4px 8px; font-size: 0.875rem; }
ol { margin: 0 0 16px; padding-left: 24px; font-size: 0.9375rem; line-height: 1.8; }
</style>
