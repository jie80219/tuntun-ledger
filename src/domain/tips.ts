import { diffDays, type DateStr } from './dates'

export type Tip = 'inapp' | 'install-ios' | 'install' | 'backup' | 'auto'

export interface TipContext {
  txCount: number
  standalone: boolean // 已從主畫面開啟
  ios: boolean
  inApp: boolean // LINE、FB 等 App 內建瀏覽器
  canPrompt: boolean // 瀏覽器提供安裝視窗（Android／桌面 Chrome）
  lastBackup: DateStr | null
  today: DateStr
  inAppDismissed: boolean
  installDismissed: boolean
  backupSnoozedUntil: DateStr | null
  autoSetup: '' | 'dismissed' | 'done'
}

export const BACKUP_MIN_TX = 10
export const BACKUP_EVERY_DAYS = 30
export const BACKUP_SNOOZE_DAYS = 7

/** 首頁一次只顯示一則提示，依資料遺失的風險排序 */
export function pickTip(c: TipContext): Tip | null {
  if (c.inApp && !c.standalone && !c.inAppDismissed) return 'inapp'
  // 內建瀏覽器沒有「加入主畫面」，關掉提示後也不改推安裝
  if (!c.inApp && !c.standalone && !c.installDismissed) {
    // iOS 的 Safari 與主畫面版各存各的資料，所以要在開始記帳前就提醒
    if (c.ios) return 'install-ios'
    if (c.canPrompt && c.txCount > 0) return 'install'
  }
  const due = !c.lastBackup || diffDays(c.lastBackup, c.today) >= BACKUP_EVERY_DAYS
  const snoozed = !!c.backupSnoozedUntil && c.today < c.backupSnoozedUntil
  if (c.txCount >= BACKUP_MIN_TX && due && !snoozed) return 'backup'
  // 還沒記帳時由歡迎卡片帶入，不重複提示
  return c.ios && c.standalone && c.txCount > 0 && !c.autoSetup ? 'auto' : null
}

export function detectPlatform(ua: string, touchPoints = 0) {
  return {
    // iPadOS 的 UA 與 Mac 相同，靠觸控點數分辨
    ios: /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1),
    line: /\bLine\//i.test(ua),
    inApp: /\bLine\/|FBAN|FBAV|Instagram|Barcelona|Threads/i.test(ua),
  }
}
