//! 對應 Finance-SPEC.md 第 9 節的驗收案例，全部走正式 HTTP 路由與真實的 SQLite 檔案。
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};
use tower::ServiceExt;
use tuntun_server::{db::Db, router, App};

const SECRET: &str = "test-secret-test-secret-test-secret";
const CSV: &str = include_str!("../../fixtures/statement-demo.csv");
const MIXED: &str = include_str!("../../fixtures/statement-mixed.csv");
const HEAD: &str =
    "external_id,account_id,kind,amount_minor,currency,occurred_at,posted_on,merchant\n";
static N: AtomicU32 = AtomicU32::new(0);

struct T {
    app: Router,
    cookie: String,
    path: String,
}
impl T {
    async fn open(path: &str) -> Self {
        let db = Db::open(path).await.unwrap();
        let app = router(App::new(db, SECRET, false), "none");
        let r = Request::post("/api/v1/session")
            .body(Body::from(json!({ "secret": SECRET }).to_string()))
            .unwrap();
        let res = app.clone().oneshot(r).await.unwrap();
        assert_eq!(res.status(), 200);
        let c = res.headers()["set-cookie"].to_str().unwrap().to_owned();
        assert!(c.contains("HttpOnly") && c.contains("SameSite=Strict"));
        Self {
            app,
            cookie: c.split(';').next().unwrap().into(),
            path: path.into(),
        }
    }
    async fn empty() -> Self {
        let p = std::env::temp_dir().join(format!(
            "tuntun-{}-{}.db",
            std::process::id(),
            N.fetch_add(1, Relaxed)
        ));
        for s in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{s}", p.display()));
        }
        Self::open(p.to_str().unwrap()).await
    }
    /// 銀行期初 10,000，卡債 0
    async fn demo() -> Self {
        let t = Self::empty().await;
        for (id, ty, open) in [
            ("bank-demo", "bank", 10_000),
            ("cash-demo", "cash", 0),
            ("card-demo", "card", 0),
        ] {
            t.ok("/accounts", json!({"id":id,"name":id,"type":ty,"opening_balance_minor":open,"opening_at":"2027-01-01T00:00:00+08:00"}))
                .await;
        }
        t
    }
    async fn send(&self, method: &str, path: &str, key: &str, body: String) -> (StatusCode, Value) {
        let mut r = Request::builder()
            .method(method)
            .uri(format!("/api/v1{path}"))
            .header("cookie", &self.cookie)
            .header("x-requested-with", "tuntun");
        if !key.is_empty() {
            r = r.header("idempotency-key", key);
        }
        self.run(r.body(Body::from(body)).unwrap()).await
    }
    async fn run(&self, r: Request<Body>) -> (StatusCode, Value) {
        let res = self.app.clone().oneshot(r).await.unwrap();
        let s = res.status();
        let b = to_bytes(res.into_body(), 1 << 24).await.unwrap();
        (s, serde_json::from_slice(&b).unwrap_or(Value::Null))
    }
    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let key = format!("auto-key-{}", N.fetch_add(1, Relaxed));
        self.send("POST", path, &key, body.to_string()).await
    }
    async fn ok(&self, path: &str, body: Value) -> Value {
        let (s, v) = self.post(path, body).await;
        assert!(s.is_success(), "{path} {s} {v}");
        v
    }
    async fn get(&self, path: &str) -> Value {
        let (s, v) = self.send("GET", path, "", String::new()).await;
        assert_eq!(s, 200, "{path} {v}");
        v
    }
    async fn preview(&self, csv: &str) -> Value {
        let (s, v) = self.send("POST", "/imports/preview", "", csv.into()).await;
        assert_eq!(s, 200, "{v}");
        v
    }
    async fn import(&self, csv: &str) -> Value {
        let p = self.preview(csv).await;
        self.ok("/imports/commit", json!({"import_id": p["import_id"]}))
            .await["counts"]
            .clone()
    }
    async fn bal(&self, id: &str) -> i64 {
        let v = self.get("/accounts").await;
        let a = v.as_array().unwrap().iter().find(|a| a["id"] == id);
        a.unwrap()["ledger_minor"].as_i64().unwrap()
    }
    async fn sum(&self) -> Value {
        self.get("/summary?month=2027-01").await
    }
    async fn txs(&self) -> Vec<Value> {
        let v = self.get("/transactions?limit=200").await;
        let v = v.as_array().unwrap().clone();
        v.into_iter().filter(|t| t["kind"] != "opening").collect()
    }
    async fn reviews(&self) -> Vec<Value> {
        self.get("/reviews").await.as_array().unwrap().clone()
    }
    async fn balanced(&self) {
        assert_eq!(self.get("/sync/status").await["unbalanced"], 0);
    }
}

fn tap(id: &str, at: &str) -> Value {
    json!({"source":"shortcut","external_id":id,"account_id":"card-demo","kind":"card_purchase","amount_minor":185,
        "currency":"TWD","occurred_at":at,"merchant":"示範餐廳","status":"pending"})
}
const NOON: &str = "2027-01-02T12:30:00+08:00";
fn row(id: &str, at: &str, shop: &str) -> String {
    format!("{id},card-demo,card_purchase,185,TWD,{at},2027-01-03,{shop}\n")
}

#[tokio::test]
async fn m1_01_and_02_full_flow() {
    let t = T::demo().await;
    let e = t.ok("/events", tap("demo-tap-001", NOON)).await;
    assert_eq!(e["status"], "pending");
    let s = t.sum().await;
    assert_eq!(
        (
            &s["expense_minor"],
            &s["pending_count"],
            &s["available_minor"]
        ),
        (&json!(0), &json!(1), &json!(9815))
    );

    let p = t.preview(CSV).await;
    assert_eq!(p["counts"]["match"], 1);
    assert_eq!(t.bal("card-demo").await, 0, "預覽不可寫入");
    t.ok("/imports/commit", json!({"import_id": p["import_id"]}))
        .await;
    let all = t.txs().await;
    assert_eq!(all.len(), 1);
    assert_eq!(all[0]["id"], e["transaction_id"]);
    assert_eq!(all[0]["status"], "posted");
    assert_eq!(all[0]["posted_on"], "2027-01-03");
    assert_eq!(all[0]["sources"], json!(["shortcut", "csv"]));
    assert_eq!(t.bal("card-demo").await, -185);

    // M1-02
    t.ok(
        "/transactions",
        json!({"kind":"card_payment","account_id":"bank-demo","counter_account_id":"card-demo",
        "amount_minor":185,"currency":"TWD","occurred_at":"2027-01-05T10:00:00+08:00"}),
    )
    .await;
    t.ok("/transactions", json!({"kind":"withdrawal","account_id":"bank-demo","counter_account_id":"cash-demo",
        "amount_minor":3000,"fee_minor":5,"currency":"TWD","occurred_at":"2027-01-05T11:00:00+08:00"})).await;
    assert_eq!(t.bal("bank-demo").await, 6810);
    assert_eq!(t.bal("cash-demo").await, 3000);
    let s = t.sum().await;
    assert_eq!(s["card_debt_minor"], 0);
    assert_eq!(s["expense_minor"], 190);
    assert_eq!(s["net_worth_minor"], 9810);

    // M1-03 的重啟部分：重開資料庫後結果一致，重匯與重送都不重複
    let t = T::open(&t.path).await;
    assert_eq!(t.import(CSV).await["duplicate"], 1);
    t.ok("/events", tap("demo-tap-001", NOON)).await;
    assert_eq!(t.sum().await, s);
    assert_eq!(t.txs().await.len(), 3);
    t.balanced().await;
}

#[tokio::test]
async fn m1_03_replay_is_idempotent() {
    let t = std::sync::Arc::new(T::demo().await);
    let jobs: Vec<_> = (0..10)
        .map(|i| {
            let t = t.clone();
            // 一半帶相同的鍵，一半只靠 external_id
            let key = if i % 2 == 0 { "same-key-1" } else { "" };
            tokio::spawn(async move {
                t.send("POST", "/events", key, tap("x", NOON).to_string())
                    .await
            })
        })
        .collect();
    let mut ids = std::collections::HashSet::new();
    for j in jobs {
        let (s, v) = j.await.unwrap();
        assert!(s.is_success(), "{v}");
        ids.insert(v["transaction_id"].to_string());
    }
    assert_eq!((ids.len(), t.txs().await.len()), (1, 1));
    let mut other = tap("x", NOON);
    other["amount_minor"] = json!(186);
    let (s, _) = t
        .send("POST", "/events", "same-key-1", other.to_string())
        .await;
    assert_eq!(s, 409, "同鍵異內容");
    let (s, _) = t.send("POST", "/events", "", other.to_string()).await;
    assert_eq!(s, 409, "同 external_id 異內容");
}

#[tokio::test]
async fn m1_04_same_shop_same_amount() {
    // 兩個正式 ID：都保留
    let t = T::demo().await;
    let two = format!(
        "{HEAD}{}{}",
        row("a", NOON, "示範餐廳"),
        row("b", NOON, "示範餐廳")
    );
    assert_eq!(t.import(&two).await["new"], 2);
    assert_eq!(t.bal("card-demo").await, -370);

    // 一筆捷徑對兩筆明細：明細都入帳，捷徑等人確認
    let t = T::demo().await;
    let e = t.ok("/events", tap("x", NOON)).await;
    assert_eq!(t.import(&two).await["review"], 2);
    assert_eq!(t.bal("card-demo").await, -370);
    let r = t.reviews().await;
    assert_eq!(r.len(), 1);
    assert_eq!(r[0]["transaction"]["id"], e["transaction_id"]);
    assert_eq!(r[0]["candidates"].as_array().unwrap().len(), 2);
    let path = format!("/reviews/{}/resolve", r[0]["id"].as_str().unwrap());
    let pick = r[0]["candidates"][1]["id"].clone();
    t.ok(&path, json!({"action":"pair","transaction_id":pick}))
        .await;
    assert_eq!(t.bal("card-demo").await, -370, "配對不改變金額");
    assert_eq!((t.txs().await.len(), t.reviews().await.len()), (2, 0));
    assert_eq!(t.import(&two).await["duplicate"], 2, "重跑不覆寫手動決定");
    assert_eq!(t.reviews().await.len(), 0);

    // 兩筆捷徑、兩筆明細，時間分得開就各自配對
    let t = T::demo().await;
    let later = "2027-01-02T12:40:00+08:00";
    t.ok("/events", tap("x", NOON)).await;
    t.ok("/events", tap("y", later)).await;
    let csv = format!(
        "{HEAD}{}{}",
        row("a", later, "示範餐廳"),
        row("b", NOON, "示範餐廳")
    );
    assert_eq!(t.import(&csv).await["match"], 2);
    for x in t.txs().await {
        assert_eq!(x["sources"], json!(["shortcut", "csv"]));
    }
}

#[tokio::test]
async fn weak_evidence_never_merges() {
    let t = T::demo().await;
    t.ok("/events", tap("x", NOON)).await;
    let csv = format!("{HEAD}{}", row("a", NOON, "另一家店"));
    assert_eq!(t.import(&csv).await["review"], 1);
    assert_eq!(t.txs().await.len(), 2);
    assert_eq!(t.reviews().await.len(), 1);
}

#[tokio::test]
async fn statement_first_then_shortcut() {
    let t = T::demo().await;
    t.import(CSV).await;
    let e = t.ok("/events", tap("x", NOON)).await;
    assert_eq!(e["status"], "posted");
    assert_eq!(t.bal("card-demo").await, -185);
    assert_eq!(t.txs().await.len(), 1);
}

#[tokio::test]
async fn overlapping_exports_without_ids() {
    let t = T::demo().await;
    let a = format!("{HEAD}{}", row("", NOON, "示範餐廳"));
    assert_eq!(t.import(&a).await["new"], 1);
    assert_eq!(t.import(&a).await["duplicate"], 1, "原檔重匯");
    let b = format!(
        "{HEAD}{}{}",
        row("", NOON, "示範餐廳"),
        row("", "2027-01-03T08:00:00+08:00", "早餐店")
    );
    let c = t.import(&b).await;
    assert_eq!((&c["match"], &c["new"]), (&json!(1), &json!(1)));
    assert_eq!(t.bal("card-demo").await, -370);
}

#[tokio::test]
async fn possible_duplicate_of_posted_waits() {
    let t = T::demo().await;
    let body = |at: &str| json!({"kind":"card_purchase","account_id":"card-demo","amount_minor":185,"currency":"TWD","occurred_at":at,"merchant":"示範餐廳"});
    t.ok("/transactions", body(NOON)).await;
    t.ok("/transactions", body(NOON)).await;
    assert_eq!(t.import(CSV).await["review"], 1);
    assert_eq!(t.bal("card-demo").await, -370, "確認前不入帳");
    let r = t.reviews().await;
    let path = format!("/reviews/{}/resolve", r[0]["id"].as_str().unwrap());
    t.ok(&path, json!({"action":"separate"})).await;
    assert_eq!(t.bal("card-demo").await, -555);
    assert_eq!(t.post(&path, json!({"action":"separate"})).await.0, 409);
    t.balanced().await;
}

#[tokio::test]
async fn split_wrong_match() {
    let t = T::demo().await;
    let e = t.ok("/events", tap("x", NOON)).await;
    t.import(CSV).await;
    let id = e["transaction_id"].as_str().unwrap().to_owned();
    let d = t.get(&format!("/transactions/{id}")).await;
    let src = d["sources"].as_array().unwrap();
    assert_eq!(
        (&src[0]["detachable"], &src[1]["detachable"]),
        (&json!(true), &json!(false))
    );
    let path = format!("/transactions/{id}/split");
    let bad = t
        .post(&path, json!({"source_event_id": src[1]["event_id"]}))
        .await;
    assert_eq!(bad.0, 409);
    let n = t
        .ok(&path, json!({"source_event_id": src[0]["event_id"]}))
        .await;
    let d = t
        .get(&format!("/transactions/{}", n["new_id"].as_str().unwrap()))
        .await;
    assert_eq!(d["status"], "pending");
    assert_eq!(t.bal("card-demo").await, -185);
    assert_eq!(t.import(CSV).await["duplicate"], 1);
    assert_eq!(t.txs().await.len(), 2, "重匯不會把拆開的再合起來");
}

#[tokio::test]
async fn m1_06_rejects_bad_input_with_reason() {
    let t = T::demo().await;
    let base = json!({"kind":"expense","account_id":"cash-demo","amount_minor":80,"currency":"TWD","occurred_at":NOON});
    for (k, v, why) in [
        ("account_id", json!("nope"), "nope"),
        ("account_id", json!("card-demo"), "銀行或現金"),
        ("amount_minor", json!(0), "金額"),
        ("amount_minor", json!(-5), "金額"),
        ("amount_minor", json!(1.5), "格式"),
        ("amount_minor", json!(i64::MAX), "金額"),
        ("currency", json!("USD"), "TWD"),
        ("occurred_at", json!("2027-01-02"), "時區"),
        ("kind", json!("stock_buy"), "stock_buy"),
        ("category_id", json!("inc-salary"), "分類"),
        ("typo", json!(1), "typo"),
    ] {
        let mut b = base.clone();
        b[k] = v;
        let (s, r) = t.post("/transactions", b).await;
        assert_eq!(s, 422, "{r}");
        assert!(r["error"].as_str().unwrap().contains(why), "{why}: {r}");
    }
    let (s, _) = t.send("POST", "/transactions", "", base.to_string()).await;
    assert_eq!(s, 400, "缺少冪等鍵");
    assert_eq!(t.txs().await.len(), 0);

    for (csv, why) in [
        ("", "缺少欄位"),
        ("a,b\n1,2\n", "external_id"),
        (HEAD, "沒有任何明細"),
    ] {
        let (s, r) = t.send("POST", "/imports/preview", "", csv.into()).await;
        assert_eq!(s, 422);
        assert!(r["error"].as_str().unwrap().contains(why), "{r}");
    }
    let c = t.import(MIXED).await;
    assert_eq!(
        c,
        json!({"new":2,"match":0,"duplicate":0,"review":2,"error":2})
    );
    assert_eq!(t.bal("card-demo").await, -120, "只有兩筆 60 元入帳");
    let p = t.preview(MIXED).await;
    let rows = t
        .get(&format!(
            "/imports/{}/rows?class=error",
            p["import_id"].as_str().unwrap()
        ))
        .await;
    assert_eq!(rows[0]["line"], 5);
    assert!(rows[0]["reason"].as_str().unwrap().contains("amount_minor"));
    assert!(rows[1]["reason"].as_str().unwrap().contains("card-unknown"));
    t.balanced().await;
}

#[tokio::test]
async fn m1_06_requires_login_and_csrf_header() {
    let t = T::demo().await;
    for (m, p) in [
        ("GET", "/accounts"),
        ("GET", "/export.csv"),
        ("POST", "/events"),
        ("POST", "/imports/commit"),
    ] {
        let r = Request::builder().method(m).uri(format!("/api/v1{p}"));
        assert_eq!(t.run(r.body(Body::empty()).unwrap()).await.0, 401, "{p}");
    }
    let r = Request::post("/api/v1/transactions").header("cookie", &t.cookie);
    assert_eq!(t.run(r.body(Body::empty()).unwrap()).await.0, 403);
    let health = t
        .app
        .clone()
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(health.status(), 200);
    assert_eq!(t.send("DELETE", "/session", "", String::new()).await.0, 200);
    assert_eq!(t.send("GET", "/accounts", "", String::new()).await.0, 401);
}

#[tokio::test]
async fn production_cookie_is_secure_and_simulator_is_off() {
    let t = T::demo().await;
    let app = router(
        App::new(Db::open(&t.path).await.unwrap(), SECRET, true),
        "none",
    );
    let login = |secret: &str| {
        Request::post("/api/v1/session")
            .body(Body::from(json!({ "secret": secret }).to_string()))
            .unwrap()
    };
    assert_eq!(
        app.clone().oneshot(login("wrong")).await.unwrap().status(),
        401
    );
    let res = app.clone().oneshot(login(SECRET)).await.unwrap();
    let c = res.headers()["set-cookie"].to_str().unwrap().to_owned();
    assert!(c.starts_with("__Host-") && c.contains("; Secure"));
    let r = Request::post("/api/v1/events")
        .header("cookie", c.split(';').next().unwrap())
        .header("x-requested-with", "tuntun")
        .body(Body::from(tap("x", NOON).to_string()))
        .unwrap();
    assert_eq!(app.clone().oneshot(r).await.unwrap().status(), 403);
    let mut last = StatusCode::OK;
    for _ in 0..12 {
        last = app.clone().oneshot(login("wrong")).await.unwrap().status();
    }
    assert_eq!(last, 429, "登入要限制次數");
}

#[tokio::test]
async fn device_token_is_limited_and_revocable() {
    let t = T::demo().await;
    let d = t.ok("/devices", json!({"name":"iPhone"})).await;
    let call = |path: &str, body: Value| {
        Request::post(format!("/api/v1{path}"))
            .header(
                "authorization",
                format!("Bearer {}", d["token"].as_str().unwrap()),
            )
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    assert_eq!(t.run(call("/events", tap("x", NOON))).await.0, 201);
    assert_eq!(t.run(call("/accounts", json!({}))).await.0, 403);
    let mut forged = tap("y", NOON);
    forged["status"] = json!("posted");
    assert_eq!(t.run(call("/events", forged)).await.0, 403);
    let mut forged = tap("y", NOON);
    forged["source"] = json!("csv");
    assert_eq!(t.run(call("/events", forged)).await.0, 403);
    let raw = std::fs::read(format!("{}-wal", t.path)).unwrap_or_default();
    let token = d["token"].as_str().unwrap().as_bytes();
    assert!(
        !raw.windows(token.len()).any(|w| w == token),
        "不可存明文權杖"
    );
    let mut limited = false;
    for _ in 0..70 {
        limited |= t.run(call("/events", tap("x", NOON))).await.0 == 429;
    }
    assert!(limited);
    t.ok(
        &format!("/devices/{}/revoke", d["id"].as_str().unwrap()),
        json!({}),
    )
    .await;
    assert_eq!(t.run(call("/events", tap("z", NOON))).await.0, 401);
}

#[tokio::test]
async fn incomplete_and_foreign_events_wait() {
    let t = T::demo().await;
    let mut e = tap("x", NOON);
    e.as_object_mut().unwrap().remove("amount_minor");
    let (s, v) = t.post("/events", e).await;
    assert_eq!((s.as_u16(), &v["status"]), (202, &json!("incomplete")));
    assert_eq!(t.txs().await.len(), 0);
    let r = t.reviews().await;
    assert_eq!(r[0]["detail"]["missing"], json!(["amount_minor"]));
    let path = format!("/reviews/{}/resolve", r[0]["id"].as_str().unwrap());
    t.ok(
        &path,
        json!({"action":"complete","fields":{"amount_minor":185}}),
    )
    .await;
    assert_eq!(t.txs().await[0]["status"], "pending");

    let mut e = tap("usd", NOON);
    e["currency"] = json!("USD");
    let v = t.ok("/events", e).await;
    let id = v["transaction_id"].as_str().unwrap();
    assert_eq!(t.reviews().await[0]["type"], "currency");
    let c = t
        .post(
            &format!("/transactions/{id}/confirm"),
            json!({"posted_on":"2027-01-03"}),
        )
        .await;
    assert_eq!(c.0, 409);
    assert_eq!(t.sum().await["pending_count"], 1, "外幣不混加");
}

#[tokio::test]
async fn refund_links_to_original() {
    let t = T::demo().await;
    t.import(CSV).await;
    let origin = t.txs().await[0]["id"].clone();
    t.import(MIXED).await;
    assert_eq!(t.bal("card-demo").await, -305);
    let r = t.reviews().await;
    let r = r.iter().find(|r| r["type"] == "refund").unwrap();
    let path = format!("/reviews/{}/resolve", r["id"].as_str().unwrap());
    t.ok(&path, json!({"action":"pair","transaction_id":origin}))
        .await;
    assert_eq!(t.bal("card-demo").await, -255);
    assert_eq!(t.sum().await["expense_minor"], 255);
    let more = json!({"kind":"card_refund","account_id":"card-demo","amount_minor":136,"currency":"TWD",
        "occurred_at":"2027-01-07T10:00:00+08:00","related_id":origin});
    assert_eq!(
        t.post("/transactions", more).await.0,
        422,
        "退款不可超過原金額"
    );
    let path = format!("/transactions/{}/reverse", origin.as_str().unwrap());
    assert_eq!(t.post(&path, json!({})).await.0, 409, "有退款不能直接沖銷");
}

#[tokio::test]
async fn correct_by_reversal_and_reclass() {
    let t = T::demo().await;
    let v = t
        .ok(
            "/transactions",
            json!({"kind":"expense","account_id":"cash-demo","amount_minor":80,"currency":"TWD",
        "occurred_at":NOON,"merchant":"小店"}),
        )
        .await;
    let id = v["id"].as_str().unwrap();
    t.ok(
        &format!("/transactions/{id}/category"),
        json!({"category_id":"exp-food"}),
    )
    .await;
    assert_eq!(t.sum().await["expense_minor"], 80);
    let next = t
        .ok(
            "/transactions",
            json!({"kind":"expense","account_id":"cash-demo","amount_minor":10,"currency":"TWD",
        "occurred_at":NOON,"merchant":"小店"}),
        )
        .await;
    let d = t
        .get(&format!("/transactions/{}", next["id"].as_str().unwrap()))
        .await;
    assert_eq!(d["category_id"], "exp-food", "沿用同商家的分類");
    t.ok(&format!("/transactions/{id}/reverse"), json!({}))
        .await;
    assert_eq!(
        t.post(&format!("/transactions/{id}/reverse"), json!({}))
            .await
            .0,
        409
    );
    assert_eq!(t.sum().await["expense_minor"], 10);
    assert_eq!(t.bal("cash-demo").await, -10);
    t.balanced().await;
}

#[tokio::test]
async fn cancelled_preauth_has_no_entries() {
    let t = T::demo().await;
    let e = t.ok("/events", tap("x", NOON)).await;
    let id = e["transaction_id"].as_str().unwrap();
    t.ok(&format!("/transactions/{id}/cancel"), json!({})).await;
    assert_eq!(t.bal("card-demo").await, 0);
    assert_eq!(t.import(CSV).await["new"], 1);
}

#[tokio::test]
async fn snapshot_opens_task_without_touching_ledger() {
    let t = T::demo().await;
    let snap = |n: i64| json!({"account_id":"bank-demo","balance_minor":n,"as_of":"2027-01-02T20:00:00+08:00"});
    assert_eq!(t.ok("/balances", snap(9_900)).await["diff_minor"], -100);
    assert_eq!(t.bal("bank-demo").await, 10_000);
    assert_eq!(t.reviews().await[0]["type"], "balance_diff");
    t.ok("/balances", snap(10_000)).await;
    assert_eq!(t.reviews().await.len(), 0);
}

#[tokio::test]
async fn stale_preview_is_refused() {
    let t = T::demo().await;
    let p = t.preview(CSV).await;
    t.ok("/events", tap("x", NOON)).await;
    let body = json!({"import_id": p["import_id"]});
    assert_eq!(t.post("/imports/commit", body).await.0, 409);
    assert_eq!(t.import(CSV).await["match"], 1);
}

#[tokio::test]
async fn search_filter_and_page() {
    let t = T::demo().await;
    let csv: String = (0..5)
        .map(|i| row(&format!("r{i}"), NOON, &format!("商店{i}")))
        .collect();
    t.import(&format!("{HEAD}{csv}")).await;
    assert_eq!(
        t.get("/transactions?q=%E5%95%86%E5%BA%973")
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(t.get("/transactions?account_id=cash-demo").await, json!([]));
    let a = t.get("/transactions?limit=2&kind=card_purchase").await;
    let last = &a[1];
    let b = t
        .get(&format!(
            "/transactions?kind=card_purchase&before={},{}",
            last["occurred_at"].as_str().unwrap(),
            last["seq"]
        ))
        .await;
    assert_eq!(b.as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn database_rejects_unbalanced_and_edits() {
    let t = T::demo().await;
    let db = Db::open(&t.path).await.unwrap();
    let run = async |sql: &'static str| sqlx::raw_sql(sql).execute(&db.write).await;
    run("INSERT INTO transactions (id,kind,account_id,amount_minor,currency,occurred_at,tz,trade_date)
         VALUES ('t','expense','cash-demo',5,'TWD','2027-01-01T00:00:00Z','+08:00','2027-01-01')").await.unwrap();
    run("INSERT INTO ledger_entries (transaction_id,account_id,amount_minor) VALUES ('t','cash-demo',-5)").await.unwrap();
    let post = "UPDATE transactions SET status='posted', posted_on='2027-01-01' WHERE id='t'";
    assert!(run(post).await.is_err());
    run("INSERT INTO ledger_entries (transaction_id,category_id,amount_minor) VALUES ('t','exp-food',5)").await.unwrap();
    run(post).await.unwrap();
    for sql in [
        "UPDATE ledger_entries SET amount_minor=9",
        "DELETE FROM ledger_entries",
        "INSERT INTO ledger_entries (transaction_id,category_id,amount_minor) VALUES ('t','exp-food',5)",
        "UPDATE transactions SET amount_minor=9 WHERE id='t'",
        "UPDATE transactions SET status='cancelled' WHERE id='t'",
        "DELETE FROM transactions",
        "DELETE FROM audit_log",
    ] {
        assert!(run(sql).await.is_err(), "{sql}");
    }
}
