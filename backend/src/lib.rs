pub mod auth;
pub mod db;
pub mod error;
pub mod import;
pub mod ingest;
pub mod ledger;
pub mod report;

use auth::{Actor, Limiter};
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Extension, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use db::{audit, digest, random_hex, Db, Write};
use error::{conflict, invalid, AppError, Result};
use ledger::Input;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::Semaphore;
use tower_http::services::ServeDir;

#[derive(Clone)]
pub struct App {
    pub db: Arc<Db>,
    pub secret_hash: String,
    /// 正式環境為真：Cookie 只走 HTTPS，且關閉模擬捷徑
    pub secure: bool,
    pub limiter: Arc<Limiter>,
    heavy: Arc<Semaphore>,
}
impl App {
    pub fn new(db: Db, secret: &str, secure: bool) -> Self {
        Self {
            db: Arc::new(db),
            secret_hash: digest(secret),
            secure,
            limiter: Default::default(),
            heavy: Arc::new(Semaphore::new(1)),
        }
    }
}

type Who = Extension<Actor>;
type Reply = Result<(StatusCode, Json<Value>)>;
fn reply((s, v): (StatusCode, Value)) -> Reply {
    Ok((s, Json(v)))
}
fn ok(v: Value) -> Reply {
    Ok((StatusCode::OK, Json(v)))
}

fn parse<T: DeserializeOwned>(b: &Bytes) -> Result<(T, Value)> {
    let bad = |e: serde_json::Error| {
        AppError::Api(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!("內容格式不正確：{e}"),
        )
    };
    let v: Value = serde_json::from_slice(b).map_err(bad)?;
    Ok((serde_json::from_value(v.clone()).map_err(bad)?, v))
}

pub fn router(app: App, web_dir: &str) -> Router {
    let api = Router::new()
        .route("/accounts", get(accounts).post(add_account))
        .route("/categories", get(categories))
        .route("/transactions", get(transactions).post(add_transaction))
        .route("/transactions/{id}", get(transaction))
        .route("/transactions/{id}/{action}", post(act))
        .route("/events", post(event))
        .route(
            "/imports/preview",
            post(preview).layer(DefaultBodyLimit::max(5 * 1024 * 1024)),
        )
        .route("/imports/commit", post(commit))
        .route("/imports/{id}/rows", get(import_rows))
        .route("/reviews", get(reviews))
        .route("/reviews/{id}/resolve", post(resolve))
        .route("/balances", get(accounts).post(add_balance))
        .route("/summary", get(summary))
        .route("/sync/status", get(sync_status))
        .route("/devices", post(add_device))
        .route("/devices/{id}/revoke", post(revoke_device))
        .route("/export.csv", get(export))
        .route("/session", get(session).delete(logout))
        .layer(middleware::from_fn_with_state(app.clone(), auth::guard))
        // 登入本身不需要登入
        .route("/session", post(login))
        .fallback(|| async { AppError::Api(StatusCode::NOT_FOUND, "沒有這個路徑".into()) });
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .nest("/api/v1", api)
        .fallback_service(ServeDir::new(web_dir))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn(security_headers))
        .with_state(app)
}

async fn security_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let cache = if path.starts_with("/api/") {
        "no-store"
    } else if path.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    let mut res = next.run(req).await;
    for (k, v) in [
        (header::CACHE_CONTROL, cache),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (
            header::CONTENT_SECURITY_POLICY,
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; \
             object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        ),
    ] {
        res.headers_mut().insert(k, HeaderValue::from_static(v));
    }
    res
}

#[derive(Deserialize)]
struct Login {
    secret: String,
}
async fn login(State(app): State<App>, b: Bytes) -> Result<Response> {
    let (l, _): (Login, _) = parse(&b)?;
    let c = auth::login(&app, &l.secret).await?;
    Ok(([(header::SET_COOKIE, c)], Json(json!({ "ok": true }))).into_response())
}
async fn logout(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    let c = auth::logout(&app, &h).await?;
    Ok(([(header::SET_COOKIE, c)], Json(json!({ "ok": true }))).into_response())
}
async fn session(State(app): State<App>) -> Reply {
    ok(json!({ "simulator": !app.secure }))
}

async fn accounts(State(app): State<App>) -> Reply {
    ok(report::accounts(&mut *app.db.read.acquire().await?).await?)
}
async fn categories(State(app): State<App>) -> Reply {
    ok(report::categories(&mut *app.db.read.acquire().await?).await?)
}
async fn transactions(State(app): State<App>, Query(f): Query<report::Filter>) -> Reply {
    ok(report::transactions(&mut *app.db.read.acquire().await?, f).await?)
}
async fn transaction(State(app): State<App>, Path(id): Path<String>) -> Reply {
    ok(report::transaction(&mut *app.db.read.acquire().await?, &id).await?)
}
async fn reviews(State(app): State<App>) -> Reply {
    ok(report::reviews(&mut *app.db.read.acquire().await?).await?)
}
async fn sync_status(State(app): State<App>) -> Reply {
    ok(report::sync_status(&mut *app.db.read.acquire().await?).await?)
}
#[derive(Deserialize)]
struct Month {
    month: Option<String>,
}
async fn summary(State(app): State<App>, Query(m): Query<Month>) -> Reply {
    ok(report::summary(&mut *app.db.read.acquire().await?, m.month).await?)
}
#[derive(Deserialize)]
struct RowQuery {
    class: Option<String>,
    after: Option<i64>,
}
async fn import_rows(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(q): Query<RowQuery>,
) -> Reply {
    let mut c = app.db.read.acquire().await?;
    ok(report::import_rows(&mut c, &id, q.class, q.after.unwrap_or(0)).await?)
}
async fn export(State(app): State<App>) -> Result<Response> {
    let csv = report::export(&mut *app.db.read.acquire().await?).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"tuntun-export.csv\"",
            ),
        ],
        csv,
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewAccount {
    pub id: Option<String>,
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    /// 資產為正，信用卡欠款為負
    #[serde(default)]
    pub opening_balance_minor: i64,
    pub opening_at: Option<String>,
}
pub async fn create_account(w: &mut Write, a: NewAccount) -> Result<Value> {
    let name = a.name.trim();
    if name.is_empty() || name.chars().count() > 50 {
        return invalid("名稱需為 1 到 50 個字");
    }
    if !["bank", "cash", "card", "investment"].contains(&a.ty.as_str()) {
        return invalid("帳戶類型不正確");
    }
    let id = a.id.unwrap_or_else(|| random_hex(8));
    if id.is_empty()
        || id.len() > 40
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return invalid("帳戶代碼只能用英數字、- 與 _，最多 40 個字元");
    }
    let dup: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? OR name=?)")
            .bind(&id)
            .bind(name)
            .fetch_one(&mut *w.tx)
            .await?;
    if dup {
        return conflict("已有相同名稱或代碼的帳戶");
    }
    sqlx::query("INSERT INTO accounts (id,name,type) VALUES (?,?,?)")
        .bind(&id)
        .bind(name)
        .bind(&a.ty)
        .execute(&mut *w.tx)
        .await?;
    if a.opening_balance_minor != 0 {
        let Some(at) = &a.opening_at else {
            return invalid("期初餘額需要時間（opening_at）");
        };
        ledger::opening(&mut w.tx, &id, a.opening_balance_minor, at).await?;
    }
    let actor = w.actor.clone();
    audit(&mut w.tx, &actor, "account", &id, json!({ "type": a.ty })).await?;
    Ok(json!({ "id": id }))
}
async fn add_account(State(app): State<App>, Extension(a): Who, h: HeaderMap, b: Bytes) -> Reply {
    let (n, v) = parse(&b)?;
    let mut w = app.db.begin(&a.name(), &h, "accounts", &v, true).await?;
    let out = create_account(&mut w, n).await?;
    reply(w.finish(StatusCode::CREATED, out).await?)
}
async fn add_transaction(
    State(app): State<App>,
    Extension(a): Who,
    h: HeaderMap,
    b: Bytes,
) -> Reply {
    let (i, v) = parse::<Input>(&b)?;
    let mut w = app
        .db
        .begin(&a.name(), &h, "transactions", &v, true)
        .await?;
    let out = ingest::manual(&mut w.tx, &a.name(), i).await?;
    reply(w.finish(StatusCode::CREATED, out).await?)
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
struct ActBody {
    posted_on: Option<String>,
    category_id: Option<String>,
    source_event_id: Option<String>,
}
async fn act(
    State(app): State<App>,
    Extension(a): Who,
    Path((id, action)): Path<(String, String)>,
    h: HeaderMap,
    b: Bytes,
) -> Reply {
    let (p, v) = parse::<ActBody>(&b)?;
    let who = a.name();
    let mut w = app
        .db
        .begin(&who, &h, &format!("transactions/{id}/{action}"), &v, true)
        .await?;
    let need = |v: Option<String>, name: &str| {
        v.ok_or_else(|| AppError::Api(StatusCode::UNPROCESSABLE_ENTITY, format!("缺少 {name}")))
    };
    let mut out = json!({ "id": id });
    match action.as_str() {
        "confirm" => {
            ingest::confirm(&mut w.tx, &who, &id, &need(p.posted_on, "posted_on")?).await?
        }
        "cancel" => ingest::cancel(&mut w.tx, &who, &id).await?,
        "reverse" => out["reversal_id"] = json!(ledger::reverse(&mut w.tx, &who, &id).await?),
        "category" => {
            ledger::reclassify(&mut w.tx, &who, &id, &need(p.category_id, "category_id")?).await?
        }
        "split" => {
            let e = need(p.source_event_id, "source_event_id")?;
            out["new_id"] = json!(ingest::split(&mut w.tx, &who, &id, &e).await?)
        }
        _ => return error::not_found("沒有這個操作"),
    }
    reply(w.finish(StatusCode::OK, out).await?)
}

async fn event(State(app): State<App>, Extension(a): Who, h: HeaderMap, b: Bytes) -> Reply {
    let (i, v) = parse::<Input>(&b)?;
    let connection = match &a {
        Actor::Device(id) => id.clone(),
        // 本機測試入口：和真的捷徑走同一條流程，正式環境關閉
        Actor::User if !app.secure => "simulator".into(),
        Actor::User => return error::forbidden("正式環境請使用裝置權杖送出事件"),
    };
    let mut w = app.db.begin(&a.name(), &h, "events", &v, false).await?;
    let (s, out) = ingest::event(&mut w.tx, &a.name(), &connection, i).await?;
    reply(w.finish(s, out).await?)
}

async fn preview(State(app): State<App>, b: Bytes) -> Reply {
    let _one = app.heavy.acquire().await;
    ok(import::preview(&app.db, &b).await?)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Commit {
    import_id: String,
}
async fn commit(State(app): State<App>, Extension(a): Who, h: HeaderMap, b: Bytes) -> Reply {
    let (p, v) = parse::<Commit>(&b)?;
    let _one = app.heavy.acquire().await;
    // 先只檢查 key；匯入本身分批提交，重送同一個 import_id 會接續或直接回覆結果
    drop(
        app.db
            .begin(&a.name(), &h, "imports/commit", &v, true)
            .await?,
    );
    let out = import::commit(&app.db, &a.name(), &p.import_id).await?;
    let w = app
        .db
        .begin(&a.name(), &h, "imports/commit", &v, true)
        .await?;
    reply(w.finish(StatusCode::OK, out).await?)
}
async fn resolve(
    State(app): State<App>,
    Extension(a): Who,
    Path(id): Path<String>,
    h: HeaderMap,
    b: Bytes,
) -> Reply {
    let (d, v) = parse(&b)?;
    let mut w = app
        .db
        .begin(&a.name(), &h, &format!("reviews/{id}"), &v, true)
        .await?;
    ingest::resolve(&mut w.tx, &a.name(), &id, d).await?;
    reply(w.finish(StatusCode::OK, json!({ "id": id })).await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    account_id: String,
    balance_minor: i64,
    as_of: String,
}
/// 銀行餘額只記成快照；有差額就開對帳任務，不改帳本
async fn add_balance(State(app): State<App>, Extension(a): Who, h: HeaderMap, b: Bytes) -> Reply {
    let (s, v) = parse::<Snapshot>(&b)?;
    if s.balance_minor.abs() > ledger::MAX_AMOUNT {
        return invalid("金額超過上限");
    }
    let at = ledger::parse_when(&s.as_of)?;
    let mut w = app.db.begin(&a.name(), &h, "balances", &v, true).await?;
    if !ledger::account_types(&mut w.tx)
        .await?
        .contains_key(&s.account_id)
    {
        return invalid(format!("找不到帳戶：{}", s.account_id));
    }
    let book: i64 = sqlx::query_scalar(
        "SELECT ifnull(sum(e.amount_minor),0) FROM ledger_entries e JOIN transactions t ON t.id=e.transaction_id
         WHERE e.account_id=? AND t.posted_on<=?",
    )
    .bind(&s.account_id)
    .bind(&at.date)
    .fetch_one(&mut *w.tx)
    .await?;
    let id = random_hex(16);
    sqlx::query("INSERT INTO balance_snapshots (id,account_id,balance_minor,ledger_minor,as_of) VALUES (?,?,?,?,?)")
        .bind(&id)
        .bind(&s.account_id)
        .bind(s.balance_minor)
        .bind(book)
        .bind(&at.utc)
        .execute(&mut *w.tx)
        .await?;
    sqlx::query(
        "UPDATE review_tasks SET status='resolved', resolution='superseded', resolved_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
         WHERE type='balance_diff' AND account_id=? AND status='open'",
    )
    .bind(&s.account_id)
    .execute(&mut *w.tx)
    .await?;
    let diff = s.balance_minor - book;
    if diff != 0 {
        let d =
            json!({ "balance_minor": s.balance_minor, "ledger_minor": book, "diff_minor": diff });
        ingest::open_review(
            &mut w.tx,
            "balance_diff",
            None,
            None,
            Some(&s.account_id),
            d,
        )
        .await?;
    }
    audit(
        &mut w.tx,
        &a.name(),
        "balance",
        &s.account_id,
        json!({ "snapshot": id }),
    )
    .await?;
    reply(
        w.finish(StatusCode::CREATED, json!({ "id": id, "diff_minor": diff }))
            .await?,
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewDevice {
    name: String,
}
/// 權杖只在這次回應出現，資料庫只存摘要，所以不留冪等紀錄
async fn add_device(State(app): State<App>, Extension(a): Who, b: Bytes) -> Reply {
    let (d, v) = parse::<NewDevice>(&b)?;
    let name = d.name.trim();
    if name.is_empty() || name.chars().count() > 50 {
        return invalid("名稱需為 1 到 50 個字");
    }
    let (id, token) = (random_hex(8), random_hex(32));
    let mut w = app
        .db
        .begin(&a.name(), &HeaderMap::new(), "devices", &v, false)
        .await?;
    sqlx::query("INSERT INTO devices (id,name,token_hash) VALUES (?,?,?)")
        .bind(&id)
        .bind(name)
        .bind(digest(&token))
        .execute(&mut *w.tx)
        .await?;
    audit(&mut w.tx, &a.name(), "device_add", &id, json!({})).await?;
    reply(
        w.finish(StatusCode::CREATED, json!({ "id": id, "token": token }))
            .await?,
    )
}
async fn revoke_device(State(app): State<App>, Extension(a): Who, Path(id): Path<String>) -> Reply {
    let mut w = app
        .db
        .begin(&a.name(), &HeaderMap::new(), "revoke", &json!({}), false)
        .await?;
    sqlx::query("UPDATE devices SET revoked_at=ifnull(revoked_at,strftime('%Y-%m-%dT%H:%M:%SZ','now')) WHERE id=?")
        .bind(&id)
        .execute(&mut *w.tx)
        .await?;
    audit(&mut w.tx, &a.name(), "device_revoke", &id, json!({})).await?;
    reply(w.finish(StatusCode::OK, json!({ "id": id })).await?)
}
