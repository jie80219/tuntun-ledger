import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'

// 預設相對路徑，放在子路徑也能用；需要固定路徑時用 VITE_BASE 指定
const base = process.env.VITE_BASE ?? './'

export default defineConfig({
  root: __dirname,
  base,
  build: { outDir: 'dist', emptyOutDir: true },
  server: { proxy: { '/api': 'http://127.0.0.1:8080' } },
  plugins: [
    vue(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'script-defer',
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: '囤囤自動帳',
        short_name: '囤囤自動帳',
        description: '個人自動記帳與資產管理',
        lang: 'zh-Hant-TW',
        theme_color: '#7a9a6b',
        background_color: '#f6f4ee',
        display: 'standalone',
        start_url: base,
        scope: base,
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      // 只預先快取靜態檔；API 不設任何 runtimeCaching，也不可退回首頁
      workbox: { globPatterns: ['**/*.{js,css,html,svg,png}'], navigateFallbackDenylist: [/\/api\//, /\/healthz$/] },
    }),
  ],
})
