//! 來源事件、跨來源配對與對帳任務。
use crate::{
    db::{audit, digest, random_hex},
    error::{conflict, forbidden, invalid, not_found, Result},
    ledger::{self, account_types, draft, Input, Txn},
};
use axum::http::StatusCode;
use chrono::{DateTime, Duration};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};

/// 配對證據：0 共同參考碼、1 同商家且兩分鐘內、2 同商家且一天內、3 證據不足
pub const WEAK: u8 = 3;
#[derive(Clone)]
pub struct Candidate {
    pub id: String,
    pub status: String,
    pub tier: u8,
    pub in_review: bool,
}

pub struct NewEvent<'a> {
    pub source: &'a str,
    pub connection: &'a str,
    pub account: Option<&'a str>,
    pub external_id: &'a str,
    pub formal: bool,
    pub file_hash: Option<&'a str>,
    pub payload: String,
}
impl NewEvent<'_> {
    pub async fn find(&self, c: &mut SqliteConnection) -> Result<Option<(String, String)>> {
        Ok(sqlx::query_as(
            "SELECT id, payload_hash FROM source_events
             WHERE source=? AND connection_id=? AND ifnull(account_id,'')=? AND external_id=?",
        )
        .bind(self.source)
        .bind(self.connection)
        .bind(self.account.unwrap_or(""))
        .bind(self.external_id)
        .fetch_optional(c)
        .await?)
    }
    pub async fn insert(&self, c: &mut SqliteConnection) -> Result<String> {
        let id = random_hex(16);
        sqlx::query(
            "INSERT INTO source_events (id,source,connection_id,account_id,external_id,has_formal_id,file_hash,payload,payload_hash)
             VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .bind(&id)
        .bind(self.source)
        .bind(self.connection)
        .bind(self.account)
        .bind(self.external_id)
        .bind(self.formal)
        .bind(self.file_hash)
        .bind(&self.payload)
        .bind(digest(&self.payload))
        .execute(c)
        .await?;
        Ok(id)
    }
}

pub async fn link(c: &mut SqliteConnection, event: &str, tx: &str, by: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO transaction_sources (source_event_id,transaction_id,matched_by) VALUES (?1,?2,?3)
         ON CONFLICT (source_event_id) DO UPDATE SET transaction_id=?2, matched_by=?3",
    )
    .bind(event)
    .bind(tx)
    .bind(by)
    .execute(c)
    .await?;
    Ok(())
}

/// 找出可能是同一筆的既有交易。不同正式 ID、不同參考碼的交易一定不列入。
pub async fn candidates(
    c: &mut SqliteConnection,
    t: &Txn,
    source: &str,
    formal: bool,
    file_hash: &str,
) -> Result<Vec<Candidate>> {
    let Ok(at) = DateTime::parse_from_rfc3339(&t.occurred_at) else {
        return invalid("時間格式不正確");
    };
    let edge = |d| {
        (at + Duration::days(d))
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string()
    };
    let rows = sqlx::query(
        "SELECT t.id, t.status, t.occurred_at, t.merchant_key, t.reference, t.amount_minor,
           EXISTS(SELECT 1 FROM review_tasks r WHERE r.transaction_id=t.id AND r.status='open' AND r.type='match') AS in_review
         FROM transactions t
         WHERE t.account_id=?1 AND t.kind=?2 AND t.currency=?3 AND t.status IN ('pending','posted') AND t.reversed_by IS NULL
           AND ((t.amount_minor=?4 AND t.occurred_at BETWEEN ?5 AND ?6) OR t.reference=?7)
           AND NOT EXISTS (SELECT 1 FROM transaction_sources s JOIN source_events e ON e.id=s.source_event_id
             WHERE s.transaction_id=t.id AND e.source=?8
               AND (?8<>'csv' OR (?9 AND e.has_formal_id) OR e.file_hash=?10))
         ORDER BY t.seq",
    )
    .bind(&t.account_id)
    .bind(&t.kind)
    .bind(&t.currency)
    .bind(t.amount_minor)
    .bind(edge(-3))
    .bind(edge(3))
    .bind(&t.reference)
    .bind(source)
    .bind(formal)
    .bind(file_hash)
    .fetch_all(c)
    .await?;
    let mut out = vec![];
    for r in rows {
        let reference: Option<String> = r.get("reference");
        let same_ref = match (&t.reference, &reference) {
            (Some(a), Some(b)) if a != b => continue,
            (Some(_), Some(_)) => true,
            _ => false,
        };
        let gap = DateTime::parse_from_rfc3339(r.get("occurred_at"))
            .map_or(i64::MAX, |o| (o - at).num_seconds().abs());
        let same_shop =
            !t.merchant_key.is_empty() && r.get::<String, _>("merchant_key") == t.merchant_key;
        let tier = if r.get::<i64, _>("amount_minor") != t.amount_minor {
            WEAK // 參考碼相同但金額不同：部分請款等，交給人判斷
        } else if same_ref {
            0
        } else if same_shop && gap <= 120 {
            1
        } else if same_shop && gap <= 86_400 {
            2
        } else {
            WEAK
        };
        out.push(Candidate {
            id: r.get("id"),
            status: r.get("status"),
            tier,
            in_review: r.get("in_review"),
        });
    }
    Ok(out)
}

pub async fn open_review(
    c: &mut SqliteConnection,
    ty: &str,
    tx: Option<&str>,
    event: Option<&str>,
    account: Option<&str>,
    detail: Value,
) -> Result<String> {
    let id = random_hex(16);
    sqlx::query("INSERT INTO review_tasks (id,type,transaction_id,source_event_id,account_id,detail) VALUES (?,?,?,?,?,?)")
        .bind(&id)
        .bind(ty)
        .bind(tx)
        .bind(event)
        .bind(account)
        .bind(detail.to_string())
        .execute(c)
        .await?;
    Ok(id)
}

/// 把候選加進某筆交易的配對任務；沒有任務就新開一個
pub async fn review_match(c: &mut SqliteConnection, tx: &str, add: &[String]) -> Result<()> {
    let open: Option<(String, String)> = sqlx::query_as(
        "SELECT id, detail FROM review_tasks WHERE transaction_id=? AND type='match' AND status='open'",
    )
    .bind(tx)
    .fetch_optional(&mut *c)
    .await?;
    let Some((id, detail)) = open else {
        open_review(
            c,
            "match",
            Some(tx),
            None,
            None,
            json!({ "candidates": add }),
        )
        .await?;
        return Ok(());
    };
    let mut list = candidate_ids(&detail);
    list.extend(add.iter().cloned());
    list.sort();
    list.dedup();
    sqlx::query("UPDATE review_tasks SET detail=? WHERE id=?")
        .bind(json!({ "candidates": list }).to_string())
        .bind(id)
        .execute(c)
        .await?;
    Ok(())
}
fn candidate_ids(detail: &str) -> Vec<String> {
    serde_json::from_str::<Value>(detail)
        .ok()
        .and_then(|v| serde_json::from_value(v["candidates"].clone()).ok())
        .unwrap_or_default()
}
async fn close_reviews(c: &mut SqliteConnection, tx: &str, why: &str) -> Result<()> {
    sqlx::query(
        "UPDATE review_tasks SET status='resolved', resolution=?, resolved_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
         WHERE transaction_id=? AND status='open'",
    )
    .bind(why)
    .bind(tx)
    .execute(c)
    .await?;
    Ok(())
}

/// 已有正式明細時入帳。退款還沒找到原交易就先保留，交給人關聯。
pub async fn settle(
    c: &mut SqliteConnection,
    tx: &str,
    posted_on: &str,
    event: &str,
) -> Result<()> {
    let t = ledger::load(c, tx).await?;
    if t.kind != "card_refund" || t.related_id.is_some() {
        return ledger::post(c, tx, posted_on, Some(event)).await;
    }
    sqlx::query("UPDATE transactions SET posted_on=? WHERE id=?")
        .bind(posted_on)
        .bind(tx)
        .execute(&mut *c)
        .await?;
    review_refund(c, &t).await
}
pub async fn review_refund(c: &mut SqliteConnection, t: &Txn) -> Result<()> {
    let open: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM review_tasks WHERE transaction_id=? AND type='refund' AND status='open')",
    )
    .bind(&t.id)
    .fetch_one(&mut *c)
    .await?;
    if open {
        return Ok(());
    }
    let list: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM transactions WHERE kind='card_purchase' AND status='posted' AND reversed_by IS NULL
         AND account_id=? AND currency=? AND amount_minor>=? AND occurred_at<=?
         ORDER BY merchant_key=? DESC, occurred_at DESC LIMIT 20",
    )
    .bind(&t.account_id)
    .bind(&t.currency)
    .bind(t.amount_minor)
    .bind(&t.occurred_at)
    .bind(&t.merchant_key)
    .fetch_all(&mut *c)
    .await?;
    open_review(
        c,
        "refund",
        Some(&t.id),
        None,
        None,
        json!({ "candidates": list }),
    )
    .await?;
    Ok(())
}

async fn event_state(c: &mut SqliteConnection, event: &str) -> Result<Value> {
    let r: Option<(String, String)> = sqlx::query_as(
        "SELECT t.id, t.status FROM transaction_sources s JOIN transactions t ON t.id=s.transaction_id WHERE s.source_event_id=?",
    )
    .bind(event)
    .fetch_optional(c)
    .await?;
    Ok(match r {
        Some((t, s)) => json!({ "event_id": event, "transaction_id": t, "status": s }),
        None => json!({ "event_id": event, "transaction_id": null, "status": "incomplete" }),
    })
}

/// 捷徑事件。只能建立待核對資料，不能宣告已入帳。
pub async fn event(
    c: &mut SqliteConnection,
    actor: &str,
    connection: &str,
    input: Input,
) -> Result<(StatusCode, Value)> {
    if input.source.as_deref() != Some("shortcut") {
        return forbidden("這個連線只能送出 source 為 shortcut 的事件");
    }
    if input.status.as_deref().unwrap_or("pending") != "pending" || input.posted_on.is_some() {
        return forbidden("捷徑只能建立待入帳事件，不能宣告已入帳");
    }
    if input.related_id.is_some() || input.category_id.is_some() {
        return invalid("事件不可指定 related_id 或 category_id");
    }
    let ext = input.external_id.clone().unwrap_or_default();
    if ext.trim().is_empty() || ext.len() > 200 {
        return invalid("external_id 為必填，最多 200 個字元");
    }
    let types = account_types(c).await?;
    if let Some(a) = &input.account_id {
        if !types.contains_key(a) {
            return invalid(format!("找不到帳戶：{a}"));
        }
    }
    let ev = NewEvent {
        source: "shortcut",
        connection,
        account: input.account_id.as_deref(),
        external_id: &ext,
        formal: true,
        file_hash: None,
        payload: json!(input).to_string(),
    };
    if let Some((id, hash)) = ev.find(c).await? {
        if hash != digest(&ev.payload) {
            return conflict("這個 external_id 已用於不同的內容");
        }
        return Ok((StatusCode::OK, event_state(c, &id).await?));
    }
    let missing = input.missing();
    if !missing.is_empty() {
        let id = ev.insert(c).await?;
        open_review(
            c,
            "incomplete",
            None,
            Some(&id),
            input.account_id.as_deref(),
            json!({ "missing": missing }),
        )
        .await?;
        return Ok((StatusCode::ACCEPTED, event_state(c, &id).await?));
    }
    let t = draft(&types, &input)?;
    let id = ev.insert(c).await?;
    place(c, actor, &id, t).await?;
    Ok((StatusCode::CREATED, event_state(c, &id).await?))
}

/// 把捷徑事件放進交易：證據充分且唯一才自動配對，否則待入帳並視需要開任務
async fn place(c: &mut SqliteConnection, actor: &str, event: &str, mut t: Txn) -> Result<()> {
    let found = candidates(c, &t, "shortcut", true, "").await?;
    let best = found.iter().map(|x| x.tier).min().unwrap_or(WEAK);
    let top: Vec<_> = found.iter().filter(|x| x.tier == best).collect();
    if best < WEAK && top.len() == 1 && !top[0].in_review {
        // 還有其他相同的待入帳交易在等同一筆明細時，不搶配
        let rivals: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM transactions WHERE status='pending' AND id<>? AND account_id=? AND kind=? AND currency=?
             AND amount_minor=? AND merchant_key=? AND abs(unixepoch(occurred_at)-unixepoch(?))<=86400",
        )
        .bind(&top[0].id)
        .bind(&t.account_id)
        .bind(&t.kind)
        .bind(&t.currency)
        .bind(t.amount_minor)
        .bind(&t.merchant_key)
        .bind(&t.occurred_at)
        .fetch_one(&mut *c)
        .await?;
        if rivals == 0 {
            link(c, event, &top[0].id, "auto").await?;
            return audit(
                c,
                actor,
                "match",
                &top[0].id,
                json!({ "event": event, "tier": best }),
            )
            .await;
        }
    }
    ledger::insert(c, &mut t).await?;
    link(c, event, &t.id, "origin").await?;
    if t.currency != "TWD" {
        open_review(c, "currency", Some(&t.id), None, None, json!({})).await?;
    } else if !found.is_empty() {
        let ids: Vec<_> = found.into_iter().map(|x| x.id).collect();
        review_match(c, &t.id, &ids).await?;
    } else if t.kind == "card_refund" {
        review_refund(c, &t).await?;
    }
    audit(c, actor, "event", &t.id, json!({ "event": event })).await
}

/// 手動交易：使用者已確認，直接入帳
pub async fn manual(c: &mut SqliteConnection, actor: &str, input: Input) -> Result<Value> {
    if input.source.is_some() || input.external_id.is_some() || input.status.is_some() {
        return invalid("手動交易不可指定 source、external_id 或 status");
    }
    let types = account_types(c).await?;
    let mut t = draft(&types, &input)?;
    if t.currency != "TWD" {
        return invalid("目前只支援 TWD");
    }
    if t.kind == "card_refund" {
        let Some(o) = &t.related_id else {
            return invalid("退款需指定原交易（related_id）");
        };
        t.category_id = ledger::refund_origin(c, &t, &o.clone()).await?.category_id;
    }
    let posted_on = t.posted_on.take().unwrap_or(t.trade_date.clone());
    let ext = random_hex(16);
    let event = NewEvent {
        source: "manual",
        connection: "user",
        account: Some(&t.account_id),
        external_id: &ext,
        formal: false,
        file_hash: None,
        payload: json!(input).to_string(),
    }
    .insert(c)
    .await?;
    ledger::insert(c, &mut t).await?;
    link(c, &event, &t.id, "origin").await?;
    ledger::post(c, &t.id, &posted_on, Some(&event)).await?;
    audit(c, actor, "create", &t.id, json!({ "event": event })).await?;
    Ok(json!({ "id": t.id, "status": "posted" }))
}

/// 使用者確認待入帳交易已入帳
pub async fn confirm(
    c: &mut SqliteConnection,
    actor: &str,
    id: &str,
    posted_on: &str,
) -> Result<()> {
    let waiting: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM review_tasks WHERE transaction_id=? AND status='open')",
    )
    .bind(id)
    .fetch_one(&mut *c)
    .await?;
    if waiting {
        return conflict("這筆交易有待確認事項，請先處理");
    }
    ledger::post(c, id, posted_on, None).await?;
    audit(c, actor, "confirm", id, json!({ "posted_on": posted_on })).await
}

/// 取消待入帳（例如預授權取消），不產生分錄
pub async fn cancel(c: &mut SqliteConnection, actor: &str, id: &str) -> Result<()> {
    let t = ledger::load(c, id).await?;
    if t.status != "pending" {
        return conflict("只有待入帳的交易可以取消");
    }
    if t.posted_on.is_some() {
        return conflict("這筆已有正式明細，不能取消，請到待確認處理");
    }
    sqlx::query("UPDATE transactions SET status='cancelled' WHERE id=?")
        .bind(id)
        .execute(&mut *c)
        .await?;
    close_reviews(c, id, "cancelled").await?;
    audit(c, actor, "cancel", id, json!({})).await
}

/// 拆分誤配：把一個來源移到新的交易
pub async fn split(c: &mut SqliteConnection, actor: &str, id: &str, event: &str) -> Result<String> {
    let t = ledger::load(c, id).await?;
    let sources: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT e.id, e.source, e.payload FROM transaction_sources s JOIN source_events e ON e.id=s.source_event_id WHERE s.transaction_id=?",
    )
    .bind(id)
    .fetch_all(&mut *c)
    .await?;
    let Some((_, source, payload)) = sources.iter().find(|s| s.0 == event) else {
        return not_found("這筆交易沒有這個來源");
    };
    if sources.len() < 2 || t.posted_by_event.as_deref() == Some(event) || t.status != "posted" {
        return conflict("這個來源是入帳依據，不能拆開");
    }
    if t.reversed_by.is_some() {
        return conflict("這筆交易已沖銷，不能拆分");
    }
    let raw: Input = serde_json::from_str(payload).unwrap_or_default();
    let mut n = t.clone();
    n.id = random_hex(16);
    n.posted_on = None;
    n.reference = raw.reference.filter(|r| !r.trim().is_empty());
    if let Some(m) = raw.merchant {
        n.merchant_key = ledger::merchant_key(&m);
        n.merchant = m;
    }
    if let Some(w) = raw.occurred_at {
        let w = ledger::parse_when(&w)?;
        (n.occurred_at, n.tz, n.trade_date) = (w.utc, w.tz, w.date);
    }
    ledger::insert(c, &mut n).await?;
    link(c, event, &n.id, "user").await?;
    if source == "csv" {
        let day = raw.posted_on.unwrap_or(n.trade_date.clone());
        ledger::post(c, &n.id, &day, Some(event)).await?;
    }
    audit(
        c,
        actor,
        "split",
        id,
        json!({ "event": event, "new_transaction": n.id }),
    )
    .await?;
    Ok(n.id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    action: String,
    #[serde(default)]
    transaction_id: Option<String>,
    #[serde(default)]
    fields: Option<Input>,
}

pub async fn resolve(c: &mut SqliteConnection, actor: &str, id: &str, d: Decision) -> Result<()> {
    type Task = (String, Option<String>, Option<String>, String, String);
    let row: Option<Task> = sqlx::query_as(
        "SELECT type, transaction_id, source_event_id, detail, status FROM review_tasks WHERE id=?",
    )
    .bind(id)
    .fetch_optional(&mut *c)
    .await?;
    let Some((ty, tx, event, detail, status)) = row else {
        return not_found("找不到這個待確認事項");
    };
    if status != "open" {
        return conflict("這個待確認事項已經處理過了");
    }
    let tx = tx.unwrap_or_default();
    match (ty.as_str(), d.action.as_str()) {
        ("match", "pair") => {
            let target = d.transaction_id.clone().unwrap_or_default();
            if !candidate_ids(&detail).contains(&target) {
                return invalid("請選擇清單中的交易");
            }
            pair(c, &tx, &target).await?;
        }
        ("match", "separate") => {
            let t = ledger::load(c, &tx).await?;
            close_reviews(c, &tx, "separate").await?;
            // 來自正式明細就入帳；只有捷徑事件則維持待入帳
            if let Some(day) = &t.posted_on {
                let ev = statement(c, &tx).await?.unwrap_or_default();
                settle(c, &tx, day, &ev).await?;
            } else if t.kind == "card_refund" {
                review_refund(c, &t).await?;
            }
        }
        ("refund", "pair") => {
            let t = ledger::load(c, &tx).await?;
            let o = d.transaction_id.clone().unwrap_or_default();
            let origin = ledger::refund_origin(c, &t, &o).await?;
            sqlx::query("UPDATE transactions SET related_id=?, category_id=? WHERE id=?")
                .bind(&o)
                .bind(&origin.category_id)
                .bind(&tx)
                .execute(&mut *c)
                .await?;
            if let Some(day) = &t.posted_on {
                let ev = statement(c, &tx).await?;
                ledger::post(c, &tx, day, ev.as_deref()).await?;
            }
        }
        ("incomplete", "complete") => {
            let event = event.clone().unwrap_or_default();
            let raw: String = sqlx::query_scalar("SELECT payload FROM source_events WHERE id=?")
                .bind(&event)
                .fetch_one(&mut *c)
                .await?;
            let (Ok(mut i), Some(f)) = (serde_json::from_str::<Input>(&raw), d.fields.clone())
            else {
                return invalid("請補上缺少的欄位");
            };
            // 只補缺少的欄位，不覆蓋來源原本的內容
            i.kind = i.kind.or(f.kind);
            i.account_id = i.account_id.or(f.account_id);
            i.amount_minor = i.amount_minor.or(f.amount_minor);
            i.currency = i.currency.or(f.currency);
            i.occurred_at = i.occurred_at.or(f.occurred_at);
            i.merchant = i.merchant.or(f.merchant);
            i.counter_account_id = i.counter_account_id.or(f.counter_account_id);
            let t = draft(&account_types(c).await?, &i)?;
            place(c, actor, &event, t).await?;
        }
        ("incomplete" | "balance_diff", "dismiss") => {}
        ("currency", "dismiss") => {
            sqlx::query("UPDATE transactions SET status='cancelled' WHERE id=?")
                .bind(&tx)
                .execute(&mut *c)
                .await?;
        }
        _ => return invalid("這個事項不支援這個處理方式"),
    }
    sqlx::query(
        "UPDATE review_tasks SET status='resolved', resolution=?, resolved_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?",
    )
    .bind(&d.action)
    .bind(id)
    .execute(&mut *c)
    .await?;
    audit(
        c,
        actor,
        "review",
        if tx.is_empty() { id } else { &tx },
        json!({ "review": id, "type": ty, "action": d.action, "target": d.transaction_id }),
    )
    .await
}

/// 這筆交易的正式明細來源
async fn statement(c: &mut SqliteConnection, tx: &str) -> Result<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT e.id FROM transaction_sources s JOIN source_events e ON e.id=s.source_event_id
         WHERE s.transaction_id=? AND e.source='csv'",
    )
    .bind(tx)
    .fetch_optional(c)
    .await?)
}

/// 把 from 的來源併入 to
async fn pair(c: &mut SqliteConnection, from: &str, to: &str) -> Result<()> {
    let (a, b) = (ledger::load(c, from).await?, ledger::load(c, to).await?);
    if a.status != "pending"
        || !matches!(b.status.as_str(), "pending" | "posted")
        || b.reversed_by.is_some()
    {
        return conflict("交易狀態已改變，請重新整理");
    }
    if a.amount_minor != b.amount_minor {
        return invalid("金額不同，不能視為同一筆；請保留為兩筆");
    }
    let clash: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM transaction_sources x JOIN source_events ex ON ex.id=x.source_event_id
           JOIN transaction_sources y ON y.transaction_id=? JOIN source_events ey ON ey.id=y.source_event_id
         WHERE x.transaction_id=? AND ex.source=ey.source AND ex.has_formal_id AND ey.has_formal_id)",
    )
    .bind(to)
    .bind(from)
    .fetch_one(&mut *c)
    .await?;
    if clash {
        return conflict("對方已有同類來源且編號不同，必須保留為兩筆");
    }
    let statement = statement(c, from).await?;
    sqlx::query(
        "UPDATE transaction_sources SET transaction_id=?, matched_by='user' WHERE transaction_id=?",
    )
    .bind(to)
    .bind(from)
    .execute(&mut *c)
    .await?;
    sqlx::query("UPDATE transactions SET status='merged', merged_into=? WHERE id=?")
        .bind(to)
        .bind(from)
        .execute(&mut *c)
        .await?;
    close_reviews(c, from, "pair").await?;
    if let (Some(ev), Some(day), "pending") = (&statement, &a.posted_on, b.status.as_str()) {
        settle(c, to, day, ev).await?;
        close_reviews(c, to, "pair").await?;
    }
    Ok(())
}
