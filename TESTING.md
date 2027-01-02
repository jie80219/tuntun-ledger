# 測試

```bash
# 後端
cd backend && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
# 前端
npm test && npm run typecheck && npm run build
# 端對端（需先完成上面的 build、cargo build --release，並有 Playwright）
node tests/e2e/server.cjs
```

不要和 Rust 編譯同時跑 `npm test`，CPU 被佔滿時同步測試會逾時。

| 範圍 | 涵蓋 |
|---|---|
| `backend/src/ledger.rs` | 資料庫直接拒絕不平衡與竄改 |
| `backend/tests/api.rs` | 驗證、CORS、冪等（含 20 個同時請求）、錯誤輸入、沖銷、期初餘額、分頁、重開與備份 |
| `tests/ledgerClient.test.ts` | 金額解析、網址限制、斷線重送 |
| `tests/e2e/server.cjs` | 真實瀏覽器與執行檔：連接、記帳、回應遺失後重送、沖銷、強制終止後資料仍在 |

端對端測試目前不在 CI 執行。未涵蓋：真實 iPhone、e2-micro、主機斷電。
