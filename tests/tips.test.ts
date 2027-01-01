import { describe, expect, it } from 'vitest'
import { detectPlatform, pickTip, type TipContext } from '../src/domain/tips'

const tip = (p: Partial<TipContext>) =>
  pickTip({
    txCount: 0, standalone: false, ios: false, inApp: false, canPrompt: false,
    lastBackup: null, today: '2026-12-26', inAppDismissed: false, installDismissed: false, backupSnoozedUntil: null, autoSetup: 'done', ...p,
  })

describe('首頁提示', () => {
  it('內建瀏覽器最優先，主畫面版不提示安裝', () => {
    expect(tip({ inApp: true, ios: true })).toBe('inapp')
    expect(tip({ standalone: true, ios: true, canPrompt: true, txCount: 1 })).toBeNull()
    // 關掉後不推安裝，但不能擋住備份提醒
    expect(tip({ inApp: true, ios: true, inAppDismissed: true })).toBeNull()
    expect(tip({ inApp: true, ios: true, inAppDismissed: true, txCount: 10 })).toBe('backup')
  })
  it('iOS 記帳前就提示；其他平台等記完第一筆且可安裝才提示', () => {
    expect(tip({ ios: true })).toBe('install-ios')
    expect(tip({ canPrompt: true })).toBeNull()
    expect(tip({ canPrompt: true, txCount: 1 })).toBe('install')
    expect(tip({ txCount: 1 })).toBeNull()
    expect(tip({ ios: true, installDismissed: true })).toBeNull()
  })
  it('滿 10 筆未備份、或超過 30 天沒備份才提醒，稍後再提醒會暫停', () => {
    const s = { standalone: true, txCount: 10 }
    expect(tip({ ...s, txCount: 9 })).toBeNull()
    expect(tip(s)).toBe('backup')
    expect(tip({ ...s, lastBackup: '2026-11-27' })).toBeNull()
    expect(tip({ ...s, lastBackup: '2026-11-26' })).toBe('backup')
    expect(tip({ ...s, backupSnoozedUntil: '2026-12-27' })).toBeNull()
    expect(tip({ ...s, backupSnoozedUntil: '2026-12-26' })).toBe('backup')
  })
  it('iPhone 主畫面版開始記帳後才提示自動記帳，備份提醒優先', () => {
    const s = { ios: true, standalone: true, txCount: 1, autoSetup: '' as const }
    expect(tip(s)).toBe('auto')
    expect(tip({ ...s, txCount: 0 })).toBeNull()
    expect(tip({ ...s, txCount: 10 })).toBe('backup')
    expect(tip({ ...s, ios: false })).toBeNull()
    expect(tip({ ...s, autoSetup: 'dismissed' })).toBeNull()
  })
  it('辨識平台', () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'
    expect(detectPlatform(mac, 0).ios).toBe(false)
    expect(detectPlatform(mac, 5).ios).toBe(true)
    expect(detectPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari Line/14.0.0')).toEqual({ ios: true, line: true, inApp: true })
    expect(detectPlatform('Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile').inApp).toBe(false)
  })
})
