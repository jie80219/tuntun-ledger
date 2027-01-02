# 囤囤帳開發守則

規格：[Finance-SPEC.md](Finance-SPEC.md)。進度：[STATUS.md](STATUS.md)、[TASKS.md](TASKS.md)。

這個儲存庫有兩個獨立的 App：

- **囤囤帳**（`src/`、`server/`）：既有的本機記帳 App，推送到 `main` 就會更新 GitHub Pages。不可因自動帳而改變它的資料與行為。
- **囤囤自動帳**（`frontend/`、`backend/`）：依 Finance-SPEC.md 開發，前端與 API 同源。共用 `src/styles.css`、`src/domain/money.ts` 與少數元件；改這些檔案時兩邊都要測。

規則：

- 介面與文件用繁體中文。
- 金額用最小單位整數，不用浮點數。不補造缺少的金額、時間或帳戶。
- 帳務寫入都在 `Db::begin` 到 `Write::finish` 之間完成；已入帳只能沖銷或寫更正分錄。
- 不同正式 ID 的交易一律保留兩筆；證據不足就開待確認事項。
- 已部署過的 migration 不可修改，只能新增。
- 不串接沒有正式授權的銀行 API，不發起付款或下單，不做行情與選股，不用 LLM。
- 未經同意不部署、不推送 `main`、不連私人信箱、不建立付費資源。
- 完成模組後更新 TASKS.md 與 STATUS.md；沒測過的不標完成。指令見 TESTING.md。
