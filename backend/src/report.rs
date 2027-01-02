//! 唯讀查詢。金額都由分錄加總，不另存餘額。
use crate::{
    error::{invalid, not_found, Result},
    ledger::merchant_key,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{QueryBuilder, Sqlite, SqliteConnection};

fn rows(v: Vec<String>) -> Value {
    Value::Array(
        v.iter()
            .filter_map(|s| serde_json::from_str(s).ok())
            .collect(),
    )
}

pub async fn accounts(c: &mut SqliteConnection) -> Result<Value> {
    Ok(rows(
        sqlx::query_scalar(
            "SELECT json_object('id',a.id,'name',a.name,'type',a.type,'currency',a.currency,
               'ledger_minor',(SELECT ifnull(sum(amount_minor),0) FROM ledger_entries WHERE account_id=a.id),
               'snapshot',(SELECT json_object('balance_minor',b.balance_minor,'as_of',b.as_of,'source',b.source,
                   'diff_minor',b.balance_minor-b.ledger_minor)
                 FROM balance_snapshots b WHERE b.account_id=a.id ORDER BY b.as_of DESC, b.rowid DESC LIMIT 1))
             FROM accounts a ORDER BY a.rowid",
        )
        .fetch_all(c)
        .await?,
    ))
}
pub async fn categories(c: &mut SqliteConnection) -> Result<Value> {
    Ok(rows(
        sqlx::query_scalar("SELECT json_object('id',id,'name',name,'kind',kind) FROM categories WHERE kind<>'equity' ORDER BY rowid")
            .fetch_all(c)
            .await?,
    ))
}

const TXN: &str = "json_object('seq',t.seq,'id',t.id,'kind',t.kind,'status',t.status,'account_id',t.account_id,
  'counter_account_id',t.counter_account_id,'category_id',t.category_id,'amount_minor',t.amount_minor,'fee_minor',t.fee_minor,
  'currency',t.currency,'occurred_at',t.occurred_at,'tz',t.tz,'trade_date',t.trade_date,'posted_on',t.posted_on,
  'merchant',t.merchant,'note',t.note,'related_id',t.related_id,'reversed_by',t.reversed_by,
  'sources',json((SELECT json_group_array(e.source) FROM transaction_sources s JOIN source_events e ON e.id=s.source_event_id WHERE s.transaction_id=t.id)),
  'reviews',(SELECT count(*) FROM review_tasks r WHERE r.transaction_id=t.id AND r.status='open'))";

#[derive(Deserialize, Default)]
pub struct Filter {
    q: Option<String>,
    status: Option<String>,
    account_id: Option<String>,
    kind: Option<String>,
    from: Option<String>,
    to: Option<String>,
    /// 上一頁最後一筆的「occurred_at,seq」
    before: Option<String>,
    limit: Option<i64>,
}
pub async fn transactions(c: &mut SqliteConnection, f: Filter) -> Result<Value> {
    let mut q: QueryBuilder<Sqlite> =
        QueryBuilder::new(format!("SELECT {TXN} FROM transactions t WHERE "));
    match &f.status {
        Some(s) => q.push("t.status=").push_bind(s.clone()),
        None => q.push("t.status IN ('pending','posted')"),
    };
    if let Some(a) = &f.account_id {
        q.push(" AND (t.account_id=").push_bind(a.clone());
        q.push(" OR t.counter_account_id=")
            .push_bind(a.clone())
            .push(")");
    }
    if let Some(k) = &f.kind {
        q.push(" AND t.kind=").push_bind(k.clone());
    }
    if let Some(d) = &f.from {
        q.push(" AND t.trade_date>=").push_bind(d.clone());
    }
    if let Some(d) = &f.to {
        q.push(" AND t.trade_date<=").push_bind(d.clone());
    }
    if let Some(s) = f.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        q.push(" AND (instr(lower(t.merchant||' '||t.note),")
            .push_bind(s.to_lowercase())
            .push(")>0");
        let key = merchant_key(s);
        if !key.is_empty() {
            q.push(" OR instr(t.merchant_key,")
                .push_bind(key)
                .push(")>0");
        }
        q.push(")");
    }
    if let Some(b) = &f.before {
        let Some((at, seq)) = b
            .split_once(',')
            .and_then(|(a, s)| Some((a, s.parse::<i64>().ok()?)))
        else {
            return invalid("before 格式不正確");
        };
        q.push(" AND (t.occurred_at,t.seq)<(")
            .push_bind(at.to_owned())
            .push(",")
            .push_bind(seq)
            .push(")");
    }
    q.push(" ORDER BY t.occurred_at DESC, t.seq DESC LIMIT ")
        .push_bind(f.limit.unwrap_or(50).clamp(1, 200));
    Ok(rows(q.build_query_scalar().fetch_all(c).await?))
}

pub async fn transaction(c: &mut SqliteConnection, id: &str) -> Result<Value> {
    let Some(t) =
        sqlx::query_scalar::<_, String>(&format!("SELECT {TXN} FROM transactions t WHERE t.id=?"))
            .bind(id)
            .fetch_optional(&mut *c)
            .await?
    else {
        return not_found("找不到這筆交易");
    };
    let mut v: Value = serde_json::from_str(&t).unwrap_or_default();
    v["sources"] = rows(
        sqlx::query_scalar(
            "SELECT json_object('event_id',e.id,'source',e.source,'external_id',e.external_id,'received_at',e.received_at,
               'matched_by',s.matched_by,'payload',json(e.payload),
               'detachable',json(iif(t.status='posted' AND t.reversed_by IS NULL AND e.id IS NOT t.posted_by_event
                 AND (SELECT count(*) FROM transaction_sources WHERE transaction_id=t.id)>1,'true','false')))
             FROM transaction_sources s JOIN source_events e ON e.id=s.source_event_id JOIN transactions t ON t.id=s.transaction_id
             WHERE t.id=? ORDER BY e.rowid",
        )
        .bind(id)
        .fetch_all(&mut *c)
        .await?,
    );
    v["entries"] = rows(
        sqlx::query_scalar(
            "SELECT json_object('name',ifnull(a.name,g.name),'amount_minor',e.amount_minor) FROM ledger_entries e
             LEFT JOIN accounts a ON a.id=e.account_id LEFT JOIN categories g ON g.id=e.category_id
             WHERE e.transaction_id=? ORDER BY e.id",
        )
        .bind(id)
        .fetch_all(&mut *c)
        .await?,
    );
    v["related"] = rows(
        sqlx::query_scalar(&format!(
            "SELECT {TXN} FROM transactions t WHERE t.related_id=?1 OR t.id=(SELECT related_id FROM transactions WHERE id=?1) ORDER BY t.seq"
        ))
        .bind(id)
        .fetch_all(&mut *c)
        .await?,
    );
    v["audit"] = rows(
        sqlx::query_scalar("SELECT json_object('at',at,'actor',actor,'action',action) FROM audit_log WHERE entity_id=? ORDER BY id")
            .bind(id)
            .fetch_all(c)
            .await?,
    );
    Ok(v)
}

pub async fn reviews(c: &mut SqliteConnection) -> Result<Value> {
    let list: Vec<String> = sqlx::query_scalar(&format!(
        "SELECT json_object('id',r.id,'type',r.type,'created_at',r.created_at,'detail',json(r.detail),'account_id',r.account_id,
           'transaction',(SELECT json({TXN}) FROM transactions t WHERE t.id=r.transaction_id),
           'event',(SELECT json(payload) FROM source_events WHERE id=r.source_event_id),
           'candidates',json((SELECT json_group_array(json({TXN})) FROM transactions t
              WHERE t.id IN (SELECT value FROM json_each(r.detail,'$.candidates')) AND t.status IN ('pending','posted') AND t.reversed_by IS NULL)))
         FROM review_tasks r WHERE r.status='open' ORDER BY r.created_at, r.rowid LIMIT 200"
    ))
    .fetch_all(c)
    .await?;
    Ok(rows(list))
}

pub async fn summary(c: &mut SqliteConnection, month: Option<String>) -> Result<Value> {
    let month = month.unwrap_or_else(|| {
        // 台北沒有日光節約時間
        (chrono::Utc::now() + chrono::Duration::hours(8))
            .format("%Y-%m")
            .to_string()
    });
    if month.len() != 7 || crate::ledger::check_date(&format!("{month}-01")).is_err() {
        return invalid("month 格式需為 YYYY-MM");
    }
    let (net, liquid, card): (i64, i64, i64) = sqlx::query_as(
        "SELECT ifnull(sum(e.amount_minor),0), ifnull(sum(e.amount_minor) FILTER (WHERE a.type IN ('bank','cash')),0),
           ifnull(-sum(e.amount_minor) FILTER (WHERE a.type='card'),0)
         FROM ledger_entries e JOIN accounts a ON a.id=e.account_id",
    )
    .fetch_one(&mut *c)
    .await?;
    let (expense, income): (i64, i64) = sqlx::query_as(
        "SELECT ifnull(sum(e.amount_minor) FILTER (WHERE g.kind='expense'),0), ifnull(-sum(e.amount_minor) FILTER (WHERE g.kind='income'),0)
         FROM ledger_entries e JOIN categories g ON g.id=e.category_id JOIN transactions t ON t.id=e.transaction_id
         WHERE t.posted_on BETWEEN ?1||'-01' AND ?1||'-31'",
    )
    .bind(&month)
    .fetch_one(&mut *c)
    .await?;
    // 轉帳、提款、繳卡費的本金不影響可動用額（卡債已另外扣除），只看手續費
    let (pending, pending_out): (i64, i64) = sqlx::query_as(
        "SELECT count(*), ifnull(sum(CASE WHEN kind IN ('card_purchase','expense') THEN amount_minor ELSE fee_minor END),0)
         FROM transactions WHERE status='pending' AND currency='TWD'",
    )
    .fetch_one(&mut *c)
    .await?;
    let reviews: i64 = sqlx::query_scalar("SELECT count(*) FROM review_tasks WHERE status='open'")
        .fetch_one(c)
        .await?;
    Ok(json!({
        "month": month, "net_worth_minor": net, "income_minor": income, "expense_minor": expense,
        "card_debt_minor": card, "available_minor": liquid - card - pending_out,
        "pending_count": pending, "review_count": reviews,
    }))
}

pub async fn sync_status(c: &mut SqliteConnection) -> Result<Value> {
    let s: String = sqlx::query_scalar(
        "SELECT json_object('revision',(SELECT revision FROM meta),
           'last_event_at',(SELECT max(received_at) FROM source_events WHERE source='shortcut'),
           'last_import_at',(SELECT max(created_at) FROM imports WHERE status='done'),
           'unbalanced',(SELECT count(*) FROM (SELECT transaction_id FROM ledger_entries GROUP BY 1 HAVING sum(amount_minor)<>0)),
           'open_reviews',(SELECT count(*) FROM review_tasks WHERE status='open'),
           'devices',json((SELECT json_group_array(json_object('id',id,'name',name,'created_at',created_at,
              'last_used_at',last_used_at,'revoked_at',revoked_at)) FROM devices)))",
    )
    .fetch_one(c)
    .await?;
    Ok(serde_json::from_str(&s).unwrap_or_default())
}

pub async fn import_rows(
    c: &mut SqliteConnection,
    id: &str,
    class: Option<String>,
    after: i64,
) -> Result<Value> {
    Ok(rows(
        sqlx::query_scalar(
            "SELECT json_object('line',line,'class',class,'reason',reason,'match_id',match_id,'row',json(payload)) FROM import_rows
             WHERE import_id=?1 AND (?2 IS NULL OR class=?2) AND line>?3 ORDER BY line LIMIT 100",
        )
        .bind(id)
        .bind(class)
        .bind(after)
        .fetch_all(c)
        .await?,
    ))
}

/// 試算表會把 = + - @ 開頭的文字當公式，匯出時加上單引號
fn safe(s: &str) -> String {
    if s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{s}")
    } else {
        s.to_owned()
    }
}
pub async fn export(c: &mut SqliteConnection) -> Result<Vec<u8>> {
    type R = (
        String,
        String,
        String,
        String,
        String,
        String,
        i64,
        i64,
        String,
        String,
        String,
        String,
        String,
    );
    let list: Vec<R> = sqlx::query_as(
        "SELECT t.id, t.kind, t.status, a.name, ifnull(b.name,''), ifnull(g.name,''), t.amount_minor, t.fee_minor, t.currency,
           t.occurred_at, ifnull(t.posted_on,''), t.merchant, t.note
         FROM transactions t JOIN accounts a ON a.id=t.account_id LEFT JOIN accounts b ON b.id=t.counter_account_id
         LEFT JOIN categories g ON g.id=t.category_id WHERE t.status IN ('pending','posted') ORDER BY t.occurred_at, t.seq",
    )
    .fetch_all(c)
    .await?;
    let mut w = csv::Writer::from_writer(b"\xef\xbb\xbf".to_vec());
    let head = [
        "id",
        "kind",
        "status",
        "account",
        "counter_account",
        "category",
        "amount_minor",
        "fee_minor",
        "currency",
        "occurred_at",
        "posted_on",
        "merchant",
        "note",
    ];
    let mut ok = w.write_record(head).is_ok();
    for r in list {
        let (amount, fee) = (r.6.to_string(), r.7.to_string());
        let cells = [
            r.0,
            r.1,
            r.2,
            safe(&r.3),
            safe(&r.4),
            safe(&r.5),
            amount,
            fee,
            r.8,
            r.9,
            r.10,
            safe(&r.11),
            safe(&r.12),
        ];
        ok &= w.write_record(&cells).is_ok();
    }
    match w.into_inner() {
        Ok(v) if ok => Ok(v),
        _ => invalid("匯出失敗"),
    }
}
