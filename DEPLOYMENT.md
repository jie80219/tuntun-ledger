# 部署（囤囤自動帳）

**尚未在真實主機驗證。** 規格要求的 OIDC 與加密備份完成前（M4），不建議公開上線。部署前先核對 GCP 免費區域、機型、磁碟、外部 IPv4、流量與網域費用。

1. 從 GitHub Actions 的「Auto ledger」下載 `tuntun-linux-x64`，把裡面的 `tuntun-linux-x64.tar.gz` 傳到 Debian 12 主機。
2. 安裝：

```bash
sudo useradd --system --shell /usr/sbin/nologin tuntun
sudo mkdir -p /opt/tuntun && sudo tar xzf tuntun-linux-x64.tar.gz -C /opt/tuntun
sudo cp /opt/tuntun/tuntun.service /etc/systemd/system/
sudo install -m 600 /dev/null /etc/tuntun.env
echo "TUNTUN_SECRET=$(openssl rand -hex 32)" | sudo tee /etc/tuntun.env >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now tuntun
curl http://127.0.0.1:8080/healthz
```

3. 安裝 Caddy，依 `deploy/Caddyfile.example` 設定網域。防火牆只開 80、443 與 SSH。
4. 以 `sudo cat /etc/tuntun.env` 取得登入金鑰，用 iPhone Safari 開啟網域並加入主畫面。

備份與升級：

```bash
sudo -u tuntun env TUNTUN_DB=/var/lib/tuntun/tuntun.db /opt/tuntun/tuntun-server backup /var/lib/tuntun/backup-$(date +%F).db
```

升級前先備份。回滾時停止服務，移開 `tuntun.db` 與 `-wal`、`-shm`，放回備份與舊版程式。備份檔沒有加密，移出主機前請自行加密。

| 環境變數 | 說明 |
|---|---|
| `TUNTUN_SECRET` | 必填，至少 32 字元 |
| `TUNTUN_DB`、`TUNTUN_ADDR`、`TUNTUN_WEB` | 預設 `tuntun.db`、`127.0.0.1:8080`、`frontend/dist` |
| `TUNTUN_DEV` | 只在本機設為 `1`：允許 http 登入並開啟模擬捷徑 |
