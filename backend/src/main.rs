use axum::http::{HeaderMap, StatusCode};
use serde_json::json;
use std::{env, process::exit};
use tuntun_server::{create_account, db::Db, router, App, NewAccount};

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("{msg}");
    exit(1)
}

fn main() {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .enable_all()
        .build()
        .unwrap_or_else(|e| fail(e))
        .block_on(run())
}

async fn run() {
    let path = env::var("TUNTUN_DB").unwrap_or_else(|_| "tuntun.db".into());
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    if let ["backup", _] = args[..] {
        if !std::path::Path::new(&path).exists() {
            fail(format!("找不到資料庫：{path}"));
        }
    }
    let db = Db::open(&path)
        .await
        .unwrap_or_else(|e| fail(format!("無法開啟資料庫：{e}")));
    match args[..] {
        [] => serve(db).await,
        ["backup", to] => {
            // VACUUM INTO 會產生一致的快照，服務執行中也能用；檔案已存在時會失敗，不覆寫
            match sqlx::query("VACUUM INTO ?")
                .bind(to)
                .execute(&db.write)
                .await
            {
                Ok(_) => println!("已備份到 {to}"),
                Err(e) => fail(format!("備份失敗：{e}")),
            }
        }
        ["seed-demo"] => seed(db).await,
        _ => fail("用法：tuntun-server [backup <檔案> | seed-demo]"),
    }
}

/// 建立合成的示範帳戶；資料庫已有帳戶就不動作
async fn seed(db: Db) {
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM accounts")
        .fetch_one(&db.read)
        .await
        .unwrap_or_else(|e| fail(e));
    if n > 0 {
        fail("資料庫已有帳戶，不建立示範資料");
    }
    let mut w = db
        .begin("seed", &HeaderMap::new(), "seed", &json!({}), false)
        .await
        .unwrap_or_else(|_| fail("無法寫入資料庫"));
    for (id, name, ty, open) in [
        ("bank-demo", "示範銀行", "bank", 10_000),
        ("cash-demo", "現金", "cash", 0),
        ("card-demo", "示範信用卡", "card", 0),
        ("invest-demo", "示範投資", "investment", 0),
    ] {
        let a = NewAccount {
            id: Some(id.into()),
            name: name.into(),
            ty: ty.into(),
            opening_balance_minor: open,
            opening_at: Some("2027-01-01T00:00:00+08:00".into()),
        };
        if create_account(&mut w, a).await.is_err() {
            fail("建立示範帳戶失敗");
        }
    }
    if w.finish(StatusCode::OK, json!({})).await.is_err() {
        fail("建立示範帳戶失敗");
    }
    println!("已建立示範帳戶");
}

async fn serve(db: Db) {
    let secret = env::var("TUNTUN_SECRET").unwrap_or_default();
    if secret.len() < 32 {
        fail("請設定 TUNTUN_SECRET（至少 32 個字元，可用 openssl rand -hex 32 產生）");
    }
    let dev = env::var("TUNTUN_DEV").is_ok_and(|v| v == "1");
    let addr = env::var("TUNTUN_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let web = env::var("TUNTUN_WEB").unwrap_or_else(|_| "frontend/dist".into());
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| fail(format!("無法監聽 {addr}：{e}")));
    if dev && !listener.local_addr().is_ok_and(|a| a.ip().is_loopback()) {
        fail("開發模式只能綁定本機位址");
    }
    println!(
        "囤囤帳伺服器已啟動：http://{addr}{}",
        if dev { "（開發模式）" } else { "" }
    );
    let app = router(App::new(db, &secret, !dev), &web);
    if let Err(e) = axum::serve(listener, app)
        .with_graceful_shutdown(stop())
        .await
    {
        fail(e)
    }
}

async fn stop() {
    use tokio::signal::unix::{signal, SignalKind};
    match signal(SignalKind::terminate()) {
        Ok(mut term) => tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        },
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}
