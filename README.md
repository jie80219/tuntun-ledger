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

- 個人帳本只存在瀏覽器的 IndexedDB，沒有帳號，也沒有使用追蹤。
- 共用帳本（選用）會在手機上用 AES-256-GCM 加密後，經過 `server/` 的中繼站（Cloudflare Worker + D1）同步給成員；中繼站沒有金鑰，看得到的只有成員數、更新時間和資料大小。沒加入共用帳本就不會連線。
- 通知自動記帳（選用）：iPhone 捷徑先在手機上略過聊天和驗證碼，再把付款通知用 HTTPS 送到同一個中繼站。中繼站收到後立刻用手機的公鑰加密，不保存明文；手機取走就刪除，最多留 30 天。
- 除了以上兩項，連網只用來下載 App 和查詢匯率，不會送出帳目。
- 換手機或清除瀏覽器資料前，請到「設定 → 資料」下載備份檔；共用帳本不在備份裡，要另外存好復原碼。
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

## 共用帳本的中繼站

需要 Node 22 以上和免費的 Cloudflare 帳號。

```bash
cd server
npx wrangler login
npx wrangler d1 create tuntun-sync          # 把 database_id 填進 wrangler.toml
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy                         # 把網址填進 .env.production 的 VITE_SYNC_URL
```

沒設定 `VITE_SYNC_URL` 時，App 不會顯示共用功能。

## 囤囤自動帳（開發中）

另一個獨立的 App：把捷徑、匯入明細與手動記帳整合成一本複式帳，資料存在自己的主機。規格見 [Finance-SPEC.md](Finance-SPEC.md)，進度見 [STATUS.md](STATUS.md)。目前只有合成資料，沒有連接任何銀行。

需要 Node.js 20 以上與 Rust stable：

```bash
npm ci && npm run build:auto
(cd backend && cargo build --release)
cp .env.example .env               # 填入 TUNTUN_SECRET
set -a; . ./.env; set +a
backend/target/release/tuntun-server seed-demo   # 建立示範帳戶（選用）
backend/target/release/tuntun-server             # 開啟 http://127.0.0.1:8080
```

登入後到「設定 → 送出模擬捷徑」，再匯入 `fixtures/statement-demo.csv`，可以看到待入帳轉為已入帳。

其他文件：[架構](ARCHITECTURE.md)、[資料庫](DATABASE.md)、[API](API.md)、[測試](TESTING.md)、[安全](SECURITY.md)、[部署](DEPLOYMENT.md)、[任務](TASKS.md)。
