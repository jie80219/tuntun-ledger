# 囤囤帳 TunTun

打開就能記的記帳網頁 App。不用註冊、離線可用，帳目只存在你的裝置。

**[立即試用 → jie80219.github.io/tuntun-ledger](https://jie80219.github.io/tuntun-ledger/)**

<p>
  <img src="docs/screenshots/home.png" width="250" alt="首頁：本月收支與每日明細">
  <img src="docs/screenshots/recurring.png" width="250" alt="週期記帳：每月與每年固定支出">
  <img src="docs/screenshots/stats.png" width="250" alt="統計圖表">
</p>

<sub>畫面為示範資料。</sub>

## 可以做什麼

- **快速記帳**：輸入金額、選分類就完成，也能貼上銀行或 LINE 通知自動帶入。
- **匯入電子發票**：讀取財政部平台下載的 CSV，重複的會略過。
- **信用卡**：依結帳日分期別，可對帳單、到期自動記繳款。
- **外幣**：每個帳戶有自己的幣別，外幣訂閱自動換算成帳戶幣別，可另計海外手續費。
- **週期記帳**：房租、訂閱、薪水到期自動補記，並統計每月與每年的固定收支。
- **預算、存錢目標、資產負債**：看得到錢花去哪、還剩多少。
- **養寵物**：連續記帳可以讓倉鼠長大。

## 你的資料在哪裡

- 帳目存在瀏覽器的 IndexedDB，沒有伺服器、沒有帳號，也沒有使用追蹤。
- 連網只用來下載 App 和查詢匯率，不會送出帳目。
- 換手機或清除瀏覽器資料前，請到「設定 → 資料」下載備份檔。
- **iPhone 請先加到主畫面再開始記**：Safari 和主畫面版的資料是分開的，搬移要靠備份檔。

## 開發

需要 Node.js 20 以上。

```bash
npm install
npm run dev      # 開發伺服器
npm test         # 測試
npm run build    # 打包
npm run typecheck  # 型別檢查
```

使用 Vue 3、Pinia、Dexie、vite-plugin-pwa。推送到 `main` 後，GitHub Actions 會測試並部署到 GitHub Pages。
