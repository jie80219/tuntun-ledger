pub mod ledger;

use axum::{
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use ledger::{Error, Ledger, NewAccount, NewEntry, Written};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use tower_http::cors::CorsLayer;

#[derive(Clone)]
struct App {
    ledger: Arc<Mutex<Ledger>>,
    token_hash: [u8; 32],
}

pub struct ApiError(StatusCode, &'static str);
impl From<Error> for ApiError {
    fn from(e: Error) -> Self {
        match e {
            Error::Invalid(m) => Self(StatusCode::UNPROCESSABLE_ENTITY, m),
            Error::NotFound(m) => Self(StatusCode::NOT_FOUND, m),
            Error::Conflict(m) => Self(StatusCode::CONFLICT, m),
            Error::Db(e) => {
                eprintln!("資料庫錯誤：{e}");
                Self(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "伺服器暫時無法處理，請稍後再試",
                )
            }
        }
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({ "error": self.1 }))).into_response()
    }
}
type ApiResult = Result<Response, ApiError>;

/// origin 是允許呼叫的前端網址，例如 https://example.github.io
pub fn router(ledger: Ledger, token: &str, origin: HeaderValue) -> Router {
    let app = App {
        ledger: Arc::new(Mutex::new(ledger)),
        token_hash: Sha256::digest(token).into(),
    };
    let cors = CorsLayer::new()
        .allow_origin(origin)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            HeaderName::from_static("idempotency-key"),
        ])
        .max_age(std::time::Duration::from_secs(3600));
    let api = Router::new()
        .route("/accounts", get(list_accounts).post(create_account))
        .route("/entries", get(list_entries).post(create_entry))
        .route("/entries/{id}/reverse", post(reverse))
        .route("/check", get(check))
        .layer(middleware::from_fn_with_state(app.clone(), auth));
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .nest("/api/v1", api)
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(cors)
        .with_state(app)
}

async fn auth(State(app): State<App>, req: Request, next: Next) -> Response {
    let given = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    // 比對雜湊並看完所有位元組，不從回應時間洩漏金鑰
    let given: [u8; 32] = Sha256::digest(given).into();
    let diff = given
        .iter()
        .zip(app.token_hash)
        .fold(0, |d, (a, b)| d | (a ^ b));
    if diff != 0 {
        return ApiError(StatusCode::UNAUTHORIZED, "存取金鑰不正確").into_response();
    }
    let mut res = next.run(req).await;
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

/// SQLite 會阻塞，所以移出 async 執行緒
async fn run<T: Send + 'static>(
    app: App,
    f: impl FnOnce(&mut Ledger) -> ledger::Result<T> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(move || {
        // 交易在 panic 時會回滾，連線仍可使用
        let mut l = app.ledger.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut l)
    })
    .await
    .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "伺服器發生錯誤"))?
    .map_err(Into::into)
}

fn key(h: &HeaderMap) -> Result<String, ApiError> {
    h.get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .ok_or(ApiError(
            StatusCode::BAD_REQUEST,
            "缺少 Idempotency-Key 標頭",
        ))
}
fn written(w: Written) -> ApiResult {
    Ok((
        if w.replayed {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        [(header::CONTENT_TYPE, "application/json")],
        w.body,
    )
        .into_response())
}

async fn list_accounts(State(app): State<App>) -> ApiResult {
    Ok(Json(run(app, |l| l.accounts()).await?).into_response())
}
async fn create_account(
    State(app): State<App>,
    h: HeaderMap,
    Json(b): Json<NewAccount>,
) -> ApiResult {
    let k = key(&h)?;
    written(run(app, move |l| l.create_account(&k, &b)).await?)
}

#[derive(Deserialize)]
struct Page {
    before: Option<i64>,
    limit: Option<u32>,
}
async fn list_entries(State(app): State<App>, Query(p): Query<Page>) -> ApiResult {
    Ok(Json(run(app, move |l| l.entries(p.before, p.limit.unwrap_or(50))).await?).into_response())
}
async fn create_entry(State(app): State<App>, h: HeaderMap, Json(b): Json<NewEntry>) -> ApiResult {
    let k = key(&h)?;
    written(run(app, move |l| l.create_entry(&k, &b)).await?)
}
async fn reverse(State(app): State<App>, h: HeaderMap, Path(id): Path<String>) -> ApiResult {
    let k = key(&h)?;
    written(run(app, move |l| l.reverse(&k, &id)).await?)
}
async fn check(State(app): State<App>) -> ApiResult {
    Ok(Json(run(app, |l| l.check()).await?).into_response())
}
