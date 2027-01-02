# 囤囤帳開發守則

- 介面與文件使用繁體中文。
- 前端：Vue 3 + TypeScript + PWA（`src/`）。後端：Rust + Axum + SQLite WAL（`backend/`）。`server/` 是既有的 Cloudflare 共用帳本中繼站，和 `backend/` 無關。
- 金額一律用最小單位整數，不可用浮點數運算。
- 後端每個寫入都要有 `Idempotency-Key`；分錄借貸必須平衡，過帳後只能沖銷。
- 已發布的 migration 不可修改，只能新增。
- 本機帳本（IndexedDB）的資料與行為不可因伺服器模式而改變。
- 不串接沒有正式 API 的銀行；不做股票分析；不加 Redis、訊息佇列、Kubernetes、本地 LLM。
- 金鑰與個人資料不可進 Git。
- 推送到 `main` 會直接更新正式網站，需先取得使用者同意。
- `Finance-SPEC.md` 尚未提供。不要自行推測 M2–M4 的內容。
- 完成模組後更新 `TASKS.md` 與 `STATUS.md`；沒測過的不標完成。檢查指令見 `TESTING.md`。
