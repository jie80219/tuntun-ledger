# 架構

```
iPhone / 瀏覽器（GitHub Pages 上的 PWA）
 ├─ 本機帳本：IndexedDB（原有功能，不經過後端）
 └─ 我的伺服器（選用）── HTTPS ──> Caddy ──> tuntun-server ──> SQLite WAL
```

`backend/` 是單一執行檔的模組化單體：

| 檔案 | 職責 |
|---|---|
| `src/ledger.rs` | 記帳核心：複式分錄、冪等、沖銷、檢查、備份。不依賴 HTTP |
| `src/lib.rs` | HTTP API、驗證、CORS |
| `src/main.rs` | 環境設定、啟動、`backup` 指令 |

## 決策

- **單一 SQLite 連線加鎖**：個人使用，省記憶體，也不會有寫入競爭。查詢在阻塞執行緒執行。
- **`synchronous=FULL`**：較慢，但已回應成功的帳在斷電後仍在。
- **沖銷而非修改**：帳目保留完整歷史。
- **前端待送區只有一筆**：送出前先存下內容與 key；結果不明時用同一把 key 重送，確認前不能記下一筆。
- **一筆帳只有一種幣別**：跨幣別轉帳尚未支援。

金融機構的 Adapter 尚未建立，等規格確認來源與欄位後再設計。
