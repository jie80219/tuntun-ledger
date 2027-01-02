//! 連線、冪等寫入與稽核。寫入只用一條連線，天然序列化。
use crate::error::{conflict, AppError, Result};
use axum::http::{HeaderMap, StatusCode};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    Row, Sqlite, SqliteConnection, SqlitePool, Transaction,
};
use std::time::Duration;

pub struct Db {
    pub read: SqlitePool,
    pub write: SqlitePool,
}

impl Db {
    pub async fn open(path: &str) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        // synchronous=FULL：已回覆成功的帳，斷電後也要在
        let opts = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(5))
            .pragma("cache_size", "-4096")
            .pragma("journal_size_limit", "8388608");
        let write = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts.clone())
            .await?;
        sqlx::migrate!("./migrations").run(&write).await?;
        let read = SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(opts.pragma("query_only", "1"))
            .await?;
        Ok(Self { read, write })
    }

    /// 開始一次寫入。need_key 為真時必須帶 Idempotency-Key；有帶就一定檢查。
    pub async fn begin(
        &self,
        actor: &str,
        headers: &HeaderMap,
        op: &str,
        body: &Value,
        need_key: bool,
    ) -> Result<Write> {
        let key = match headers.get("idempotency-key") {
            None if need_key => {
                return Err(AppError::Api(
                    StatusCode::BAD_REQUEST,
                    "缺少 Idempotency-Key 標頭".into(),
                ))
            }
            None => None,
            Some(v) => match v.to_str() {
                Ok(k) if (8..=100).contains(&k.len()) => Some(k.to_owned()),
                _ => {
                    return Err(AppError::Api(
                        StatusCode::BAD_REQUEST,
                        "Idempotency-Key 需為 8 到 100 個 ASCII 字元".into(),
                    ))
                }
            },
        };
        // serde_json 的物件依鍵排序，欄位順序不同仍視為相同內容
        let hash = digest(format!("{op}\n{body}"));
        let mut tx = self.write.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(k) = &key {
            let seen = sqlx::query(
                "SELECT request_hash, status, response FROM idempotency_keys WHERE actor=? AND key=?",
            )
            .bind(actor)
            .bind(k)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(r) = seen {
                if r.get::<String, _>(0) != hash {
                    return conflict("這個 Idempotency-Key 已用於不同的內容");
                }
                return Err(AppError::Replay(StatusCode::OK, r.get(2)));
            }
        }
        Ok(Write {
            tx,
            actor: actor.to_owned(),
            key: key.map(|k| (k, hash)),
        })
    }
}

/// 帳務、來源、冪等紀錄都在同一個交易；沒有 finish 就全部回滾
pub struct Write {
    pub tx: Transaction<'static, Sqlite>,
    pub actor: String,
    key: Option<(String, String)>,
}
impl Write {
    pub async fn finish(mut self, status: StatusCode, body: Value) -> Result<(StatusCode, Value)> {
        if let Some((key, hash)) = &self.key {
            sqlx::query("INSERT INTO idempotency_keys (actor,key,request_hash,status,response) VALUES (?,?,?,?,?)")
                .bind(&self.actor)
                .bind(key)
                .bind(hash)
                .bind(status.as_u16())
                .bind(body.to_string())
                .execute(&mut *self.tx)
                .await?;
        }
        bump(&mut self.tx).await?;
        self.tx.commit().await?;
        Ok((status, body))
    }
}

pub async fn bump(c: &mut SqliteConnection) -> Result<i64> {
    Ok(
        sqlx::query_scalar("UPDATE meta SET revision = revision + 1 RETURNING revision")
            .fetch_one(c)
            .await?,
    )
}

pub async fn audit(
    c: &mut SqliteConnection,
    actor: &str,
    action: &str,
    entity: &str,
    detail: Value,
) -> Result<()> {
    sqlx::query("INSERT INTO audit_log (actor,action,entity_id,detail) VALUES (?,?,?,?)")
        .bind(actor)
        .bind(action)
        .bind(entity)
        .bind(detail.to_string())
        .execute(c)
        .await?;
    Ok(())
}

pub fn digest(s: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(s))
}
pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    getrandom::fill(&mut b).expect("系統亂數不可用");
    hex(&b)
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
