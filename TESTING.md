# 測試（囤囤自動帳）

```bash
npm ci
npm test && npm run typecheck && npm run build:auto
(cd backend && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test && cargo build --release)
node tests/e2e/auto.cjs        # 需要 Playwright 與 Chromium；目前不在 CI 執行
```

Rust 編譯時不要同時跑 `npm test`，CPU 被佔滿時既有的同步測試會逾時。

| 案例 | 測試 |
|---|---|
| M1-01、02 | `m1_01_and_02_full_flow`、端對端 |
| M1-03 | `m1_03_replay_is_idempotent`、端對端（強制終止後重啟） |
| M1-04 | `m1_04_same_shop_same_amount` |
| M1-05 | `tests/autoLedger.test.ts`、端對端（離線、回應遺失） |
| M1-06 | `m1_06_*`、`database_rejects_unbalanced_and_edits` |

## iPhone 實機步驟（尚未執行）

需要可用 HTTPS 開啟的伺服器；開發模式只綁本機，手機連不到。

1. 用 Safari 開啟網址並登入，加入主畫面，從主畫面開啟後再登入一次。
2. 新增現金帳戶，記一筆支出，確認總覽金額。
3. 開飛航模式，記 80 元現金支出，應顯示「待同步 1 筆」。關掉 App 再打開，筆數應仍在。
4. 關閉飛航模式並打開 App，待同步應歸零，且只有一筆 80 元。
5. 在「設定 → 匯入明細」選擇「檔案」App 裡的 CSV，確認可以預覽。
