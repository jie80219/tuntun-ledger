# API

除了 `GET /healthz`，路徑都以 `/api/v1` 開頭，並需要 `Authorization: Bearer <金鑰>`。
POST 另需 `Idempotency-Key`（16–100 個可見 ASCII 字元）。第一次成功回 201，重送回 200 與相同內容；同一把 key 換了內容回 409。

| 方法與路徑 | 說明 |
|---|---|
| `GET /accounts` | 所有帳戶、分類與各幣別餘額 |
| `POST /accounts` | 新增帳戶或分類，可附期初餘額 |
| `GET /entries?limit=50&before=<seq>` | 新到舊；`limit` 最多 200 |
| `POST /entries` | 新增分錄 |
| `POST /entries/{id}/reverse` | 沖銷，每筆限一次 |
| `GET /check` | 檢查資料庫完整性與借貸平衡 |

```json
// POST /accounts
{"name":"信用卡","kind":"liability","currency":"TWD","opening_balance":-3000,"opening_date":"2027-01-01"}
// POST /entries
{"date":"2027-01-02","currency":"TWD","note":"午餐","lines":[
  {"account_id":"exp-food","amount":120},{"account_id":"cash-twd","amount":-120}]}
```

`kind` 可為 `asset`、`liability`、`income`、`expense`；後兩者的 `currency` 必須是 `null`。

業務錯誤回 `{"error":"說明"}`：400 缺標頭、401 金鑰錯誤、404 找不到、409 衝突、422 內容不正確、500 伺服器錯誤。JSON 語法錯誤等框架層的拒絕可能是純文字。
