import { defineStore } from 'pinia'
import type { SchedulerResult } from '../domain/scheduler'

export type ThemeMode = 'auto' | 'light' | 'dark'
export type Accent = 'olive' | 'berry' | 'sky' | 'peach'
export type FontScale = 0.9 | 1 | 1.15 | 1.3

// 只是個人偏好，存 localStorage；讀寫失敗（無痕模式等）時退回預設值
function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : (JSON.parse(v) as T)
  } catch {
    return fallback
  }
}
function save(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* ignore */
  }
}

export const useUi = defineStore('ui', {
  state: () => ({
    bookId: load('cl.bookId', ''),
    theme: load<ThemeMode>('cl.theme', 'auto'),
    accent: load<Accent>('cl.accent', 'olive'),
    fontScale: load<FontScale>('cl.fontScale', 1),
    toast: '' as string,
    scheduler: null as SchedulerResult | null,
    locked: false,
    transferInList: load('cl.transferInList', true),
    adjustInList: load('cl.adjustInList', true),
    inAppDismissed: load('cl.inAppDismissed', false),
    installDismissed: load('cl.installDismissed', false),
    // 自動記帳精靈：'' 還沒看過、dismissed 首頁不再提示、done 完成
    autoSetup: load<'' | 'dismissed' | 'done'>('cl.autoSetup', ''),
    backupSnoozedUntil: load<string | null>('cl.backupSnoozedUntil', null),
  }),
  actions: {
    setBook(id: string) {
      this.bookId = id
      save('cl.bookId', id)
    },
    setTheme(t: ThemeMode) {
      this.theme = t
      save('cl.theme', t)
      applyTheme(this.theme, this.accent)
    },
    setAccent(a: Accent) {
      this.accent = a
      save('cl.accent', a)
      applyTheme(this.theme, this.accent)
    },
    setFontScale(f: FontScale) {
      this.fontScale = f
      save('cl.fontScale', f)
      applyFontScale(f)
    },
    setInList(kind: 'transfer' | 'adjust', v: boolean) {
      if (kind === 'transfer') this.transferInList = v
      else this.adjustInList = v
      save(kind === 'transfer' ? 'cl.transferInList' : 'cl.adjustInList', v)
    },
    dismissInApp() {
      this.inAppDismissed = true
      save('cl.inAppDismissed', true)
    },
    dismissInstall() {
      this.installDismissed = true
      save('cl.installDismissed', true)
    },
    setAutoSetup(v: 'dismissed' | 'done') {
      this.autoSetup = v
      save('cl.autoSetup', v)
    },
    snoozeBackup(until: string) {
      this.backupSnoozedUntil = until
      save('cl.backupSnoozedUntil', until)
    },
    notify(msg: string) {
      this.toast = msg
      setTimeout(() => {
        if (this.toast === msg) this.toast = ''
      }, 2600)
    },
  },
})

export function applyTheme(mode: ThemeMode, accent: Accent) {
  const el = document.documentElement
  if (mode === 'auto') delete el.dataset.theme
  else el.dataset.theme = mode
  el.dataset.accent = accent
}

export function applyFontScale(f: FontScale) {
  document.documentElement.style.setProperty('--font-scale', String(f))
}
