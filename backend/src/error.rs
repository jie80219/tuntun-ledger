use axum::{
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};

#[derive(Debug)]
pub enum AppError {
    Api(StatusCode, String),
    /// 冪等重送：不再執行，直接回覆第一次的結果
    Replay(StatusCode, String),
}
pub type Result<T> = std::result::Result<T, AppError>;

pub fn invalid<T>(m: impl Into<String>) -> Result<T> {
    Err(AppError::Api(StatusCode::UNPROCESSABLE_ENTITY, m.into()))
}
pub fn conflict<T>(m: impl Into<String>) -> Result<T> {
    Err(AppError::Api(StatusCode::CONFLICT, m.into()))
}
pub fn not_found<T>(m: impl Into<String>) -> Result<T> {
    Err(AppError::Api(StatusCode::NOT_FOUND, m.into()))
}
pub fn forbidden<T>(m: impl Into<String>) -> Result<T> {
    Err(AppError::Api(StatusCode::FORBIDDEN, m.into()))
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        eprintln!("資料庫錯誤：{e}");
        Self::Api(
            StatusCode::INTERNAL_SERVER_ERROR,
            "伺服器暫時無法處理，請稍後再試".into(),
        )
    }
}
impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            Self::Api(s, m) => (s, Json(serde_json::json!({ "error": m }))).into_response(),
            Self::Replay(s, body) => (
                s,
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (
                        header::HeaderName::from_static("idempotency-replayed"),
                        "true",
                    ),
                ],
                body,
            )
                .into_response(),
        }
    }
}
