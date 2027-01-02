use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use tower::ServiceExt;
use tuntun_server::{ledger, ledger::Ledger, router};

const TOKEN: &str = "test-token-test-token-test-token-00";
const ORIGIN: &str = "https://app.example";

fn app() -> Router {
    router(Ledger::in_memory().unwrap(), TOKEN, ORIGIN.parse().unwrap())
}
async fn call(
    app: &Router,
    method: &str,
    path: &str,
    key: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"))
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json");
    if !key.is_empty() {
        req = req.header("idempotency-key", format!("{key}-0123456789abcdef"));
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
fn lunch(amount: i64) -> Value {
    json!({"date":"2027-01-02","currency":"TWD","note":"午餐","lines":[
        {"account_id":"exp-food","amount":amount},{"account_id":"cash-twd","amount":-amount}]})
}
async fn balance(app: &Router, id: &str) -> i64 {
    let (_, v) = call(app, "GET", "/accounts", "", Value::Null).await;
    let a = v
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == id)
        .unwrap();
    a["balances"][0]["amount"].as_i64().unwrap_or(0)
}
fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("tuntun-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn requires_token() {
    let app = app();
    for auth in [None, Some("Bearer wrong"), Some(TOKEN)] {
        let mut r = Request::get("/api/v1/accounts");
        if let Some(a) = auth {
            r = r.header("authorization", a);
        }
        let res = app
            .clone()
            .oneshot(r.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn cors_only_allows_configured_origin() {
    let r = Request::builder()
        .method("OPTIONS")
        .uri("/api/v1/entries")
        .header("origin", "https://evil.example")
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "authorization,idempotency-key",
        )
        .body(Body::empty())
        .unwrap();
    let res = app().oneshot(r).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["access-control-allow-origin"], ORIGIN);
}

#[tokio::test]
async fn entry_updates_both_sides() {
    let app = app();
    assert_eq!(
        call(&app, "POST", "/entries", "a", lunch(120)).await.0,
        StatusCode::CREATED
    );
    assert_eq!(balance(&app, "cash-twd").await, -120);
    assert_eq!(balance(&app, "exp-food").await, 120);
    let (_, c) = call(&app, "GET", "/check", "", Value::Null).await;
    assert_eq!(c["ok"], true);
}

#[tokio::test]
async fn same_key_writes_once_even_concurrently() {
    let app = app();
    let tasks: Vec<_> = (0..20)
        .map(|_| {
            let app = app.clone();
            tokio::spawn(async move { call(&app, "POST", "/entries", "same", lunch(100)).await })
        })
        .collect();
    let mut created = 0;
    let mut ids = std::collections::HashSet::new();
    for t in tasks {
        let (s, v) = t.await.unwrap();
        created += (s == StatusCode::CREATED) as i32;
        ids.insert(v["id"].as_str().unwrap().to_owned());
    }
    assert_eq!((created, ids.len()), (1, 1));
    assert_eq!(balance(&app, "cash-twd").await, -100);
    let (s, _) = call(&app, "POST", "/entries", "same", lunch(101)).await;
    assert_eq!(s, StatusCode::CONFLICT);
}

#[tokio::test]
async fn rejects_bad_entries_and_keeps_key_usable() {
    let app = app();
    let edit = |f: fn(&mut Value)| {
        let mut v = lunch(100);
        f(&mut v);
        v
    };
    let bad = [
        edit(|v| v["lines"][0]["amount"] = json!(99)),
        edit(|v| v["lines"][0]["amount"] = json!(100.5)),
        edit(|v| v["lines"][0]["amount"] = json!(0)),
        edit(|v| v["lines"][0]["account_id"] = json!("nope")),
        edit(|v| v["lines"] = json!([])),
        edit(|v| v["date"] = json!("2027-02-30")),
        edit(|v| v["date"] = json!("now")),
        edit(|v| v["currency"] = json!("USD")),
        lunch(i64::MAX),
    ];
    for b in bad {
        let (s, _) = call(&app, "POST", "/entries", "k", b.clone()).await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{b}");
    }
    assert_eq!(
        call(&app, "POST", "/entries", "", lunch(1)).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(balance(&app, "cash-twd").await, 0);
    assert_eq!(
        call(&app, "POST", "/entries", "k", lunch(100)).await.0,
        StatusCode::CREATED
    );
}

#[tokio::test]
async fn reverse_once() {
    let app = app();
    let (_, e) = call(&app, "POST", "/entries", "a", lunch(100)).await;
    let path = format!("/entries/{}/reverse", e["id"].as_str().unwrap());
    let (s, r) = call(&app, "POST", &path, "r1", Value::Null).await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(
        call(&app, "POST", &path, "r1", Value::Null).await,
        (StatusCode::OK, r.clone())
    );
    assert_eq!(
        call(&app, "POST", &path, "r2", Value::Null).await.0,
        StatusCode::CONFLICT
    );
    let again = format!("/entries/{}/reverse", r["id"].as_str().unwrap());
    assert_eq!(
        call(&app, "POST", &again, "r3", Value::Null).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&app, "POST", "/entries/none/reverse", "r4", Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(balance(&app, "cash-twd").await, 0);
    let (_, list) = call(&app, "GET", "/entries", "", Value::Null).await;
    assert_eq!(list[1]["reversed_by"], r["id"]);
}

#[tokio::test]
async fn account_with_opening_balance() {
    let app = app();
    let card = json!({"name":"信用卡","kind":"liability","currency":"TWD","opening_balance":-3000,"opening_date":"2027-01-01"});
    let (s, v) = call(&app, "POST", "/accounts", "c", card.clone()).await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(balance(&app, v["id"].as_str().unwrap()).await, -3000);
    assert_eq!(balance(&app, "opening").await, 3000);
    assert_eq!(
        call(&app, "POST", "/accounts", "c2", card).await.0,
        StatusCode::CONFLICT
    );
    // 期初失敗時帳戶也不能留下
    let half = json!({"name":"銀行","kind":"asset","currency":"TWD","opening_balance":5});
    assert_eq!(
        call(&app, "POST", "/accounts", "b", half).await.0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let (_, all) = call(&app, "GET", "/accounts", "", Value::Null).await;
    assert!(!all.as_array().unwrap().iter().any(|a| a["name"] == "銀行"));
}

#[tokio::test]
async fn pages_newest_first() {
    let app = app();
    for i in 1..=5 {
        call(&app, "POST", "/entries", &format!("p{i}"), lunch(i)).await;
    }
    let (_, a) = call(&app, "GET", "/entries?limit=2", "", Value::Null).await;
    assert_eq!(a[0]["lines"][0]["amount"], 5);
    let (_, b) = call(
        &app,
        "GET",
        &format!("/entries?limit=9&before={}", a[1]["seq"]),
        "",
        Value::Null,
    )
    .await;
    assert_eq!(b.as_array().unwrap().len(), 3);
}

#[test]
fn survives_reopen_and_backs_up_while_open() {
    let dir = temp("backup");
    let (db, copy) = (dir.join("a.db"), dir.join("b.db"));
    let entry: ledger::NewEntry = serde_json::from_value(lunch(77)).unwrap();
    let key = "0123456789abcdef";
    Ledger::open(&db)
        .unwrap()
        .create_entry(key, &entry)
        .unwrap();
    let mut open = Ledger::open(&db).unwrap();
    assert!(open.create_entry(key, &entry).unwrap().replayed);
    ledger::backup(&db, &copy).unwrap();
    assert!(ledger::backup(&db, &copy).is_err(), "不可覆寫既有備份");
    let restored = Ledger::open(&copy).unwrap();
    assert!(restored.check().unwrap().ok);
    assert_eq!(restored.entries(None, 10).unwrap().len(), 1);
    drop((open, restored));
    std::fs::remove_dir_all(dir).unwrap();
}
