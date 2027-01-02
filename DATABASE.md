# 資料庫（囤囤自動帳）

結構與說明在 `backend/migrations/0001_init.sql`，啟動時由 SQLx 自動升級。

| 資料表 | 用途 |
|---|---|
| `accounts`、`categories` | 帳戶；收入、支出與期初權益分類 |
| `transactions`、`ledger_entries` | 交易與分錄。借方為正、貸方為負 |
| `source_events`、`transaction_sources` | 來源原始欄位，以及它屬於哪筆交易 |
| `review_tasks`、`audit_log` | 待確認事項；只能新增的處理紀錄 |
| `balance_snapshots` | 實際餘額快照與當時帳本值 |
| `imports`、`import_rows` | 匯入預覽與進度 |
| `idempotency_keys`、`sessions`、`devices`、`meta` | 冪等、登入、權杖摘要、資料版本 |

交易狀態：`pending` 待入帳（沒有分錄）、`posted` 已入帳、`cancelled` 已取消、`merged` 已併入其他交易。

由觸發器保證：交易必須先待入帳；入帳時至少兩行分錄且總和為 0；入帳後金額、帳戶、入帳日與分錄不可更改；交易與處理紀錄不可刪除。

餘額不另外儲存，一律由分錄加總。
