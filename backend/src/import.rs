//! CSV 匯入：先預覽分類，確認後每 100 筆一個短交易寫入，中斷可續做。
use crate::{
    db::{audit, bump, digest, random_hex, Db},
    error::{conflict, invalid, not_found, AppError, Result},
    ingest::{
        self, candidates, link, open_review, review_match, settle, Candidate, NewEvent, WEAK,
    },
    ledger::{self, account_types, draft, Input, Txn},
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::collections::HashMap;

const BATCH: i64 = 100;
const REQUIRED: [&str; 8] = [
    "external_id",
    "account_id",
    "kind",
    "amount_minor",
    "currency",
    "occurred_at",
    "posted_on",
    "merchant",
];
const OPTIONAL: [&str; 4] = ["counter_account_id", "fee_minor", "reference", "note"];

struct Row {
    line: i64,
    input: Input,
    txn: Option<Txn>,
    class: &'static str,
    reason: String,
    match_id: Option<String>,
    found: Vec<Candidate>,
}

fn parse(bytes: &[u8]) -> Result<Vec<Row>> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    if std::str::from_utf8(bytes).is_err() {
        return invalid("檔案需為 UTF-8 編碼的 CSV");
    }
    let mut reader = csv::ReaderBuilder::new().flexible(true).from_reader(bytes);
    let head: Vec<String> = match reader.headers() {
        Ok(h) => h.iter().map(|s| s.trim().to_owned()).collect(),
        Err(_) => return invalid("無法讀取標題列"),
    };
    let missing: Vec<_> = REQUIRED
        .iter()
        .filter(|r| !head.iter().any(|h| h == *r))
        .copied()
        .collect();
    if !missing.is_empty() {
        return invalid(format!("標題列缺少欄位：{}", missing.join("、")));
    }
    for (i, h) in head.iter().enumerate() {
        if !REQUIRED.contains(&h.as_str()) && !OPTIONAL.contains(&h.as_str()) {
            return invalid(format!("不認得的欄位：{h}"));
        }
        if head[..i].contains(h) {
            return invalid(format!("欄位重複：{h}"));
        }
    }
    let mut rows = vec![];
    let mut rec = csv::StringRecord::new();
    loop {
        match reader.read_record(&mut rec) {
            Ok(false) => break,
            Ok(true) => {}
            Err(e) => return invalid(format!("CSV 格式錯誤：{e}")),
        }
        let line = rec.position().map_or(0, |p| p.line()) as i64;
        let get = |name: &str| {
            let i = head.iter().position(|h| h == name)?;
            rec.get(i).map(str::trim).filter(|s| !s.is_empty())
        };
        let text = |name: &str| get(name).map(str::to_owned);
        let mut bad = (rec.len() != head.len())
            .then(|| format!("欄位數應為 {}，實際為 {}", head.len(), rec.len()));
        let mut number = |name: &str| match get(name).map(str::parse::<i64>) {
            Some(Err(_)) => {
                bad.get_or_insert(format!("{name} 需為整數"));
                None
            }
            Some(Ok(n)) => Some(n),
            None => None,
        };
        let (amount_minor, fee_minor) = (number("amount_minor"), number("fee_minor"));
        let input = Input {
            external_id: text("external_id"),
            account_id: text("account_id"),
            kind: text("kind"),
            amount_minor,
            fee_minor,
            currency: text("currency"),
            occurred_at: text("occurred_at"),
            posted_on: text("posted_on"),
            merchant: text("merchant"),
            counter_account_id: text("counter_account_id"),
            reference: text("reference"),
            note: text("note"),
            ..Default::default()
        };
        rows.push(Row {
            line,
            input,
            txn: None,
            class: if bad.is_some() { "error" } else { "new" },
            reason: bad.unwrap_or_default(),
            match_id: None,
            found: vec![],
        });
    }
    if rows.is_empty() {
        return invalid("檔案沒有任何明細");
    }
    Ok(rows)
}

fn event<'a>(i: &'a Input, ext: &'a str, file_hash: &'a str) -> NewEvent<'a> {
    NewEvent {
        source: "csv",
        connection: "csv",
        account: i.account_id.as_deref(),
        external_id: ext,
        formal: i.external_id.is_some(),
        file_hash: Some(file_hash),
        payload: json!(i).to_string(),
    }
}
/// 沒有穩定編號時，用檔案摘要加列號辨識同一個檔案的重匯
fn external_id(i: &Input, file_hash: &str, line: i64) -> String {
    i.external_id
        .clone()
        .unwrap_or_else(|| format!("{file_hash}:{line}"))
}

async fn classify(c: &mut SqliteConnection, rows: &mut [Row], file_hash: &str) -> Result<()> {
    let types = account_types(c).await?;
    let mut seen: HashMap<(String, String), String> = HashMap::new();
    for r in rows.iter_mut().filter(|r| r.class == "new") {
        let t = match draft(&types, &r.input) {
            Ok(t) if t.posted_on.is_some() => t,
            Ok(_) => {
                (r.class, r.reason) = ("error", "缺少入帳日 posted_on".into());
                continue;
            }
            Err(AppError::Api(_, m)) => {
                (r.class, r.reason) = ("error", m);
                continue;
            }
            Err(e) => return Err(e),
        };
        let ext = external_id(&r.input, file_hash, r.line);
        let ev = event(&r.input, &ext, file_hash);
        let hash = digest(&ev.payload);
        let old = match seen.insert((t.account_id.clone(), ext.clone()), hash.clone()) {
            Some(h) => Some(h),
            None => ev.find(c).await?.map(|x| x.1),
        };
        if let Some(h) = old {
            (r.class, r.reason) = if h == hash {
                ("duplicate", "已匯入過，會略過".into())
            } else {
                ("error", "同一編號已存在但內容不同，不會寫入".into())
            };
            continue;
        }
        if t.currency == "TWD" {
            r.found = candidates(c, &t, "csv", ev.formal, file_hash).await?;
        } else {
            (r.class, r.reason) = ("review", "目前只支援 TWD，會保留待確認，不計入總額".into());
        }
        r.txn = Some(t);
    }

    // 由強到弱逐級配對；列與交易必須互為唯一，才自動配對
    let mut taken: Vec<String> = vec![];
    let mut open: Vec<usize> = (0..rows.len())
        .filter(|&i| rows[i].class == "new" && !rows[i].found.is_empty())
        .collect();
    for tier in 0..WEAK {
        let mut wanted: HashMap<String, usize> = HashMap::new();
        let top: Vec<(usize, Vec<Candidate>)> = open
            .iter()
            .map(|&i| {
                let v: Vec<_> = rows[i]
                    .found
                    .iter()
                    .filter(|x| x.tier == tier && !taken.contains(&x.id))
                    .cloned()
                    .collect();
                for x in &v {
                    *wanted.entry(x.id.clone()).or_default() += 1;
                }
                (i, v)
            })
            .filter(|(_, v)| !v.is_empty())
            .collect();
        for (i, v) in top {
            if v.len() == 1 && wanted[&v[0].id] == 1 && !v[0].in_review {
                taken.push(v[0].id.clone());
                rows[i].class = "match";
                rows[i].reason = if v[0].status == "pending" {
                    "與待入帳交易相符，會轉為已入帳"
                } else {
                    "與已入帳交易相符，只新增來源"
                }
                .into();
                rows[i].match_id = Some(v[0].id.clone());
            } else {
                rows[i].class = "review";
            }
            open.retain(|&x| x != i);
        }
    }
    for r in rows.iter_mut().filter(|r| !r.found.is_empty()) {
        r.found.retain(|x| !taken.contains(&x.id));
        if r.class == "match" {
            continue;
        }
        if r.found.is_empty() {
            r.class = "new";
            continue;
        }
        r.class = "review";
        r.reason = if r.found.iter().all(|x| x.status == "pending") {
            "會入帳；另有相似的待入帳交易需要你確認是否為同一筆"
        } else {
            "可能與既有交易重複，確認前不會入帳"
        }
        .into();
    }
    for r in rows.iter_mut() {
        if r.input.kind.as_deref() == Some("card_refund")
            && r.class == "new"
            && r.input.currency.as_deref() == Some("TWD")
        {
            (r.class, r.reason) = ("review", "退款需要你選擇原交易，確認前不會入帳".into());
        }
        if r.class == "new" && r.reason.is_empty() {
            r.reason = "新交易，會直接入帳".into();
        }
    }
    Ok(())
}

pub async fn preview(db: &Db, bytes: &[u8]) -> Result<Value> {
    let mut rows = parse(bytes)?;
    let (id, file_hash) = (random_hex(16), digest(bytes));
    let mut tx = db.write.begin_with("BEGIN IMMEDIATE").await?;
    classify(&mut tx, &mut rows, &file_hash).await?;
    // 預覽只是暫存；舊的未確認預覽一天後清掉
    sqlx::query("DELETE FROM imports WHERE status='preview' AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 day')")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO imports (id,file_hash,revision) VALUES (?,?,(SELECT revision FROM meta))",
    )
    .bind(&id)
    .bind(&file_hash)
    .execute(&mut *tx)
    .await?;
    for r in &rows {
        sqlx::query("INSERT INTO import_rows (import_id,line,class,reason,payload,match_id,candidates) VALUES (?,?,?,?,?,?,?)")
            .bind(&id)
            .bind(r.line)
            .bind(r.class)
            .bind(&r.reason)
            .bind(json!(r.input).to_string())
            .bind(&r.match_id)
            .bind(json!(r.found.iter().map(|x| [&x.id, &x.status]).collect::<Vec<_>>()).to_string())
            .execute(&mut *tx)
            .await?;
    }
    let counts = counts(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(json!({ "import_id": id, "counts": counts }))
}

async fn counts(c: &mut SqliteConnection, id: &str) -> Result<Value> {
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT class, count(*) FROM import_rows WHERE import_id=? GROUP BY class")
            .bind(id)
            .fetch_all(c)
            .await?;
    let mut v = json!({ "new": 0, "match": 0, "duplicate": 0, "review": 0, "error": 0 });
    for (k, n) in rows {
        v[k] = json!(n);
    }
    Ok(v)
}

/// 每批都確認帳務沒有被其他操作改過；有變動就停下，已寫入的列重新預覽時會顯示重複
pub async fn commit(db: &Db, actor: &str, id: &str) -> Result<Value> {
    loop {
        let mut tx = db.write.begin_with("BEGIN IMMEDIATE").await?;
        let head: Option<(String, String, i64, i64)> = sqlx::query_as(
            "SELECT file_hash, status, revision, (SELECT revision FROM meta) FROM imports WHERE id=?",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((file_hash, status, expected, actual)) = head else {
            return not_found("找不到這次預覽，請重新選擇檔案");
        };
        if status == "done" {
            let counts = counts(&mut tx, id).await?;
            return Ok(json!({ "import_id": id, "counts": counts }));
        }
        if expected != actual {
            return conflict("預覽後帳務有變動，請重新預覽再確認");
        }
        let rows: Vec<(i64, String, String, Option<String>, String)> = sqlx::query_as(
            "SELECT line, class, payload, match_id, candidates FROM import_rows
             WHERE import_id=? AND done=0 AND class IN ('new','match','review') ORDER BY line LIMIT ?",
        )
        .bind(id)
        .bind(BATCH)
        .fetch_all(&mut *tx)
        .await?;
        let last = (rows.len() as i64) < BATCH;
        let types = account_types(&mut tx).await?;
        for (line, class, payload, match_id, found) in rows {
            let input: Input = match serde_json::from_str(&payload) {
                Ok(i) => i,
                Err(_) => return invalid("預覽資料損壞，請重新預覽"),
            };
            let found: Vec<[String; 2]> = serde_json::from_str(&found).unwrap_or_default();
            let ext = external_id(&input, &file_hash, line);
            let ev = event(&input, &ext, &file_hash).insert(&mut tx).await?;
            write_row(
                &mut tx,
                actor,
                draft(&types, &input)?,
                &ev,
                &class,
                match_id.as_deref(),
                &found,
            )
            .await?;
            sqlx::query("UPDATE import_rows SET done=1 WHERE import_id=? AND line=?")
                .bind(id)
                .bind(line)
                .execute(&mut *tx)
                .await?;
        }
        let revision = bump(&mut tx).await?;
        sqlx::query("UPDATE imports SET revision=?, status=? WHERE id=?")
            .bind(revision)
            .bind(if last { "done" } else { "preview" })
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if last {
            audit(&mut tx, actor, "import", id, json!({ "file": file_hash })).await?;
        }
        tx.commit().await?;
    }
}

async fn write_row(
    c: &mut SqliteConnection,
    actor: &str,
    mut t: Txn,
    event: &str,
    class: &str,
    match_id: Option<&str>,
    found: &[[String; 2]],
) -> Result<()> {
    let day = t.posted_on.clone().unwrap_or_default();
    if let ("match", Some(m)) = (class, match_id) {
        link(c, event, m, "auto").await?;
        if ledger::load(c, m).await?.status == "pending" {
            sqlx::query(
                "UPDATE transactions SET fee_minor=?, reference=ifnull(reference,?) WHERE id=?",
            )
            .bind(t.fee_minor)
            .bind(&t.reference)
            .bind(m)
            .execute(&mut *c)
            .await?;
            settle(c, m, &day, event).await?;
        }
        return audit(c, actor, "match", m, json!({ "event": event })).await;
    }
    ledger::insert(c, &mut t).await?;
    link(c, event, &t.id, "origin").await?;
    let ids: Vec<String> = found.iter().map(|x| x[0].clone()).collect();
    if t.currency != "TWD" {
        open_review(c, "currency", Some(&t.id), None, None, json!({})).await?;
    } else if found.iter().any(|x| x[1] == "posted") {
        // 可能重複計算，先不入帳
        review_match(c, &t.id, &ids).await?;
    } else {
        ingest::settle(c, &t.id, &day, event).await?;
        for pending in &ids {
            review_match(c, pending, std::slice::from_ref(&t.id)).await?;
        }
    }
    audit(c, actor, "import_row", &t.id, json!({ "event": event })).await
}
