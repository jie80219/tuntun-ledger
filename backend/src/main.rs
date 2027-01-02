use std::{env, path::PathBuf, process::exit};
use tuntun_server::{ledger, router};

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("{msg}");
    exit(1)
}

fn main() {
    let db = PathBuf::from(env::var("TUNTUN_DB").unwrap_or_else(|_| "tuntun.db".into()));
    let args: Vec<String> = env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => {}
        ["backup", to] => match ledger::backup(&db, to.as_ref()) {
            Ok(()) => return println!("已備份到 {to}"),
            Err(e) => fail(format!("備份失敗：{e:?}")),
        },
        _ => fail("用法：tuntun-server [backup <檔案>]"),
    }

    let token = env::var("TUNTUN_TOKEN").unwrap_or_default();
    if token.len() < 32 {
        fail("請設定 TUNTUN_TOKEN（至少 32 個字元，可用 openssl rand -hex 32 產生）");
    }
    let origin = env::var("TUNTUN_ORIGIN")
        .ok()
        .filter(|o| o != "*")
        .and_then(|o| o.parse().ok())
        .unwrap_or_else(|| fail("請設定 TUNTUN_ORIGIN（前端網址，不可用 *）"));
    let addr = env::var("TUNTUN_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let ledger =
        ledger::Ledger::open(&db).unwrap_or_else(|e| fail(format!("無法開啟資料庫：{e:?}")));
    let app = router(ledger, &token, origin);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .enable_all()
        .build()
        .unwrap_or_else(|e| fail(e));
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind(&addr)
            .await
            .unwrap_or_else(|e| fail(format!("無法監聽 {addr}：{e}")));
        println!("囤囤帳伺服器已啟動：{addr}");
        if let Err(e) = axum::serve(listener, app)
            .with_graceful_shutdown(stop())
            .await
        {
            fail(e)
        }
    });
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
