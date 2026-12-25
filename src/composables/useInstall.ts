import { shallowRef } from 'vue'
import { detectPlatform } from '../domain/tips'

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const deferred = shallowRef<InstallPromptEvent | null>(null)

/** 事件只在載入初期觸發一次，所以在 main.ts 就要開始監聽 */
export function listenInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferred.value = e as InstallPromptEvent
  })
  window.addEventListener('appinstalled', () => (deferred.value = null))
}

export function useInstall() {
  const platform = detectPlatform(navigator.userAgent, navigator.maxTouchPoints)
  const standalone =
    matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
  async function install() {
    const e = deferred.value
    if (!e) return
    deferred.value = null // 同一個事件只能用一次
    await e.prompt()
  }
  return { ...platform, standalone, deferred, install }
}
