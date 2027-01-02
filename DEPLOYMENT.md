# 部署

前端：推送到 `main` 後由 GitHub Actions 部署到 GitHub Pages。
後端：GitHub Actions 只編譯並產出執行檔，部署由人手動進行。**以下步驟尚未在真實主機驗證。**

需要 Debian 12 的 e2-micro，以及指向它的網域（iPhone 上的網頁只能連 HTTPS）。防火牆只開 80、443 與 SSH。

1. 從 Actions 的 Backend 執行結果下載 `tuntun-server-linux-x64`，解壓後傳到主機。
2. 在主機上安裝：

```bash
sudo useradd --system --shell /usr/sbin/nologin tuntun
sudo install -m 755 tuntun-server /usr/local/bin/
sudo install -m 644 tuntun.service /etc/systemd/system/
sudo install -m 600 /dev/null /etc/tuntun.env
printf 'TUNTUN_TOKEN=%s\nTUNTUN_ORIGIN=https://你的前端網域\n' "$(openssl rand -hex 32)" | sudo tee /etc/tuntun.env >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now tuntun
curl http://127.0.0.1:8080/healthz
```

`TUNTUN_ORIGIN` 填你實際打開 App 的網域，全部小寫、不含路徑，例如 `https://0xkamel.github.io`。填錯時 App 會顯示連不上伺服器。

3. 安裝 Caddy，`/etc/caddy/Caddyfile` 內容如下，再執行 `sudo systemctl reload caddy`：

```
你的網域 {
  reverse_proxy 127.0.0.1:8080
}
```

4. 用 `sudo cat /etc/tuntun.env` 取得金鑰，在 App 的「設定 → 我的伺服器」輸入。

## 備份與還原

```bash
sudo -u tuntun env TUNTUN_DB=/var/lib/tuntun/tuntun.db tuntun-server backup /var/lib/tuntun/backup-$(date +%F).db
```

備份檔沒有加密，請複製到主機以外的安全位置。不會覆寫同名檔案。
還原時先停止服務，把現有的 `tuntun.db`、`tuntun.db-wal`、`tuntun.db-shm` 一起移開，再放入備份檔並確認擁有者是 `tuntun`。

升級前先備份，再替換執行檔並重新啟動。

| 環境變數 | 說明 |
|---|---|
| `TUNTUN_TOKEN` | 必填，至少 32 字元 |
| `TUNTUN_ORIGIN` | 必填，前端來源，不含路徑 |
| `TUNTUN_DB` | 預設 `tuntun.db` |
| `TUNTUN_ADDR` | 預設 `127.0.0.1:8080` |
