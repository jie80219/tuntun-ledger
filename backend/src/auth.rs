//! 單一使用者登入（Cookie）與捷徑裝置權杖（Bearer，只能送事件）。
use crate::{
    db::{digest, random_hex, Db},
    error::{forbidden, AppError, Result},
    App,
};
use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

const DAYS: u32 = 30;

#[derive(Clone)]
pub enum Actor {
    User,
    Device(String),
}
impl Actor {
    pub fn name(&self) -> String {
        match self {
            Self::User => "user".into(),
            Self::Device(id) => format!("device:{id}"),
        }
    }
}

/// 每分鐘固定次數。單一程序、單人使用，記憶體計數即可。
#[derive(Default)]
pub struct Limiter(Mutex<HashMap<String, (Instant, u32)>>);
impl Limiter {
    pub fn hit(&self, who: &str, max: u32) -> Result<()> {
        let mut m = self.0.lock().unwrap_or_else(|p| p.into_inner());
        m.retain(|_, v| v.0.elapsed() < Duration::from_secs(60));
        let e = m.entry(who.to_owned()).or_insert((Instant::now(), 0));
        e.1 += 1;
        if e.1 > max {
            return Err(AppError::Api(
                StatusCode::TOO_MANY_REQUESTS,
                "次數太多，請一分鐘後再試".into(),
            ));
        }
        Ok(())
    }
}

fn unauthorized() -> AppError {
    AppError::Api(StatusCode::UNAUTHORIZED, "請先登入".into())
}
fn cookie_name(secure: bool) -> &'static str {
    if secure {
        "__Host-tuntun"
    } else {
        "tuntun"
    }
}
fn cookie(app: &App, value: &str, age: u32) -> Result<HeaderValue> {
    let secure = if app.secure { "; Secure" } else { "" };
    format!(
        "{}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}{secure}",
        cookie_name(app.secure)
    )
    .parse()
    .map_err(|_| unauthorized())
}
fn session(app: &App, h: &HeaderMap) -> Option<String> {
    h.get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|p| p.trim().split_once('='))
        .find(|(k, _)| *k == cookie_name(app.secure))
        .map(|(_, v)| digest(v))
}

pub async fn login(app: &App, secret: &str) -> Result<HeaderValue> {
    app.limiter.hit("login", 10)?;
    // 比對雜湊並看完所有位元組，不從回應時間洩漏
    let diff = digest(secret)
        .bytes()
        .zip(app.secret_hash.bytes())
        .fold(0, |d, (a, b)| d | (a ^ b));
    if diff != 0 {
        return Err(AppError::Api(
            StatusCode::UNAUTHORIZED,
            "登入金鑰不正確".into(),
        ));
    }
    let token = random_hex(32);
    sqlx::query("DELETE FROM sessions WHERE expires_at < datetime('now')")
        .execute(&app.db.write)
        .await?;
    sqlx::query("INSERT INTO sessions VALUES (?, datetime('now', ?))")
        .bind(digest(&token))
        .bind(format!("+{DAYS} days"))
        .execute(&app.db.write)
        .await?;
    cookie(app, &token, DAYS * 86_400)
}
pub async fn logout(app: &App, h: &HeaderMap) -> Result<HeaderValue> {
    if let Some(s) = session(app, h) {
        sqlx::query("DELETE FROM sessions WHERE token_hash=?")
            .bind(s)
            .execute(&app.db.write)
            .await?;
    }
    cookie(app, "", 0)
}

async fn who(app: &App, method: &Method, path: &str, h: &HeaderMap) -> Result<Actor> {
    if let Some(v) = h.get(header::AUTHORIZATION) {
        let token = v
            .to_str()
            .ok()
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or("");
        let id = device(&app.db, token).await?;
        // 裝置權杖外洩時，最多只能新增待核對事件
        if method != Method::POST || !path.ends_with("/events") {
            return forbidden("這個權杖只能送出事件");
        }
        app.limiter.hit(&id, 60)?;
        return Ok(Actor::Device(id));
    }
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE token_hash=? AND expires_at > datetime('now'))",
    )
    .bind(session(app, h).ok_or_else(unauthorized)?)
    .fetch_one(&app.db.read)
    .await?;
    if !ok {
        return Err(unauthorized());
    }
    // 跨站表單帶不了自訂標頭；伺服器也沒有開放 CORS
    if method != Method::GET && h.get("x-requested-with").is_none_or(|v| v != "tuntun") {
        return forbidden("缺少 X-Requested-With 標頭");
    }
    Ok(Actor::User)
}
async fn device(db: &Db, token: &str) -> Result<String> {
    sqlx::query_scalar(
        "UPDATE devices SET last_used_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE token_hash=? AND revoked_at IS NULL RETURNING id",
    )
    .bind(digest(token))
    .fetch_optional(&db.write)
    .await?
    .ok_or_else(|| AppError::Api(StatusCode::UNAUTHORIZED, "權杖無效或已撤銷".into()))
}

pub async fn guard(State(app): State<App>, mut req: Request, next: Next) -> Response {
    // Request 的內容不能跨執行緒共用，先取出需要的部分
    let (method, path, headers) = (
        req.method().clone(),
        req.uri().path().to_owned(),
        req.headers().clone(),
    );
    match who(&app, &method, &path, &headers).await {
        Ok(actor) => {
            req.extensions_mut().insert(actor);
            next.run(req).await
        }
        Err(e) => e.into_response(),
    }
}
