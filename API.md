# API

完整定義見 [docs/openapi.yaml](docs/openapi.yaml)。以 curl 模擬捷徑（權杖在 App 的「設定 → 新增裝置權杖」建立）：

```bash
curl -X POST http://127.0.0.1:8080/api/v1/events -H "Authorization: Bearer $DEVICE_TOKEN" -d '{
  "source":"shortcut","external_id":"demo-tap-001","account_id":"card-demo","kind":"card_purchase",
  "amount_minor":185,"currency":"TWD","occurred_at":"2027-01-02T12:30:00+08:00","merchant":"示範餐廳","status":"pending"}'
```

CSV 必要欄位見 `fixtures/statement-demo.csv`，另可加 `counter_account_id`、`fee_minor`、`reference`、`note`。沒有穩定編號時，`external_id` 留空。
