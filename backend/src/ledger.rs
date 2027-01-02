//! 複式記帳核心：欄位檢查、分錄、入帳、沖銷、改分類。
use crate::{
    db::{audit, random_hex},
    error::{conflict, invalid, not_found, Result},
};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::HashMap;

/// 單筆上限，遠低於 i64 與 JavaScript 安全整數，加總不會失真
pub const MAX_AMOUNT: i64 = 1_000_000_000_000;

/// 事件、CSV 與手動輸入共用的欄位。缺少的欄位保持 None，不補假值。
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(deny_unknown_fields, default)]
pub struct Input {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counter_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount_minor: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fee_minor: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub posted_on: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merchant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_id: Option<String>,
}
impl Input {
    pub fn missing(&self) -> Vec<&'static str> {
        [
            ("kind", self.kind.is_none()),
            ("account_id", self.account_id.is_none()),
            ("amount_minor", self.amount_minor.is_none()),
            ("currency", self.currency.is_none()),
            ("occurred_at", self.occurred_at.is_none()),
        ]
        .into_iter()
        .filter_map(|(n, m)| m.then_some(n))
        .collect()
    }
}

#[derive(Clone, sqlx::FromRow)]
pub struct Txn {
    pub id: String,
    pub kind: String,
    pub status: String,
    pub account_id: String,
    pub counter_account_id: Option<String>,
    pub category_id: Option<String>,
    pub amount_minor: i64,
    pub fee_minor: i64,
    pub currency: String,
    pub occurred_at: String,
    pub tz: String,
    pub trade_date: String,
    pub posted_on: Option<String>,
    pub merchant: String,
    pub merchant_key: String,
    pub note: String,
    pub reference: Option<String>,
    pub related_id: Option<String>,
    pub reversed_by: Option<String>,
    pub posted_by_event: Option<String>,
}

pub type AccountTypes = HashMap<String, String>;
pub async fn account_types(c: &mut SqliteConnection) -> Result<AccountTypes> {
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT id, type FROM accounts")
        .fetch_all(c)
        .await?;
    Ok(rows.into_iter().collect())
}

pub struct When {
    pub utc: String,
    pub tz: String,
    pub date: String,
}
pub fn parse_when(s: &str) -> Result<When> {
    let Ok(t) = DateTime::parse_from_rfc3339(s) else {
        return invalid("時間需含日期、時間與時區，例如 2027-01-02T12:30:00+08:00");
    };
    Ok(When {
        utc: t
            .with_timezone(&Utc)
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string(),
        tz: t.format("%:z").to_string(),
        date: t.format("%Y-%m-%d").to_string(),
    })
}
pub fn check_date(s: &str) -> Result<()> {
    match NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        Ok(d) if d.format("%Y-%m-%d").to_string() == s => Ok(()),
        _ => invalid("日期格式需為 YYYY-MM-DD"),
    }
}
/// 商家比對用：全形轉半形、忽略大小寫與符號
pub fn merchant_key(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// 檢查欄位並組成尚未寫入的交易
pub fn draft(types: &AccountTypes, i: &Input) -> Result<Txn> {
    let missing = i.missing();
    if !missing.is_empty() {
        return invalid(format!("缺少欄位：{}", missing.join("、")));
    }
    let (kind, account_id, currency) = (
        i.kind.clone().unwrap_or_default(),
        i.account_id.clone().unwrap_or_default(),
        i.currency.clone().unwrap_or_default(),
    );
    let amount = i.amount_minor.unwrap_or_default();
    let fee = i.fee_minor.unwrap_or(0);
    if !(1..=MAX_AMOUNT).contains(&amount) {
        return invalid("金額需為正整數（最小貨幣單位），且不可超過上限");
    }
    if !(0..=MAX_AMOUNT).contains(&fee) {
        return invalid("手續費不可為負數，且不可超過上限");
    }
    if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_uppercase()) {
        return invalid("幣別需為 3 個大寫字母");
    }
    let Some(ty) = types.get(&account_id).map(String::as_str) else {
        return invalid(format!("找不到帳戶：{account_id}"));
    };
    let counter = match &i.counter_account_id {
        None => None,
        Some(id) => match types.get(id) {
            Some(t) => Some(t.as_str()),
            None => return invalid(format!("找不到對方帳戶：{id}")),
        },
    };
    let money = |t: &str| matches!(t, "bank" | "cash");
    let ok = match kind.as_str() {
        "card_purchase" | "card_refund" => ty == "card" && counter.is_none(),
        "expense" | "income" => money(ty) && counter.is_none(),
        "card_payment" => money(ty) && counter == Some("card"),
        "withdrawal" => ty == "bank" && counter == Some("cash"),
        "transfer" => {
            ty != "card"
                && counter.is_some_and(|t| t != "card")
                && i.counter_account_id.as_deref() != Some(&account_id)
        }
        _ => return invalid(format!("不支援的交易種類：{kind}")),
    };
    if !ok {
        return invalid(match kind.as_str() {
            "card_purchase" | "card_refund" => "刷卡與退款的帳戶需為信用卡，且沒有對方帳戶",
            "expense" | "income" => "支出與收入的帳戶需為銀行或現金，且沒有對方帳戶",
            "card_payment" => "繳卡費需由銀行或現金帳戶，繳到信用卡（counter_account_id）",
            "withdrawal" => "提款需由銀行帳戶，提到現金帳戶（counter_account_id）",
            _ => "轉帳需在兩個不同的非信用卡帳戶之間（counter_account_id）",
        });
    }
    if fee > 0 && counter.is_none() {
        return invalid("只有提款、轉帳與繳卡費可以填手續費");
    }
    if counter.is_some() && i.category_id.is_some() {
        return invalid("提款、轉帳與繳卡費不需要分類");
    }
    if i.related_id.is_some() && kind != "card_refund" {
        return invalid("只有退款可以關聯原交易");
    }
    if let Some(d) = &i.posted_on {
        check_date(d)?;
    }
    let text = |v: &Option<String>| v.as_deref().unwrap_or("").trim().to_owned();
    let (merchant, note) = (text(&i.merchant), text(&i.note));
    if merchant.chars().count() > 100 || note.chars().count() > 500 {
        return invalid("商家最多 100 個字，備註最多 500 個字");
    }
    let when = parse_when(i.occurred_at.as_deref().unwrap_or_default())?;
    Ok(Txn {
        id: random_hex(16),
        kind,
        status: "pending".into(),
        account_id,
        counter_account_id: i.counter_account_id.clone(),
        category_id: i.category_id.clone(),
        amount_minor: amount,
        fee_minor: fee,
        currency,
        occurred_at: when.utc,
        tz: when.tz,
        trade_date: when.date,
        posted_on: i.posted_on.clone(),
        merchant_key: merchant_key(&merchant),
        merchant,
        note,
        reference: Some(text(&i.reference)).filter(|r| !r.is_empty()),
        related_id: i.related_id.clone(),
        reversed_by: None,
        posted_by_event: None,
    })
}

pub async fn load(c: &mut SqliteConnection, id: &str) -> Result<Txn> {
    match sqlx::query_as("SELECT * FROM transactions WHERE id=?")
        .bind(id)
        .fetch_optional(c)
        .await?
    {
        Some(t) => Ok(t),
        None => not_found("找不到這筆交易"),
    }
}

/// 寫入待入帳交易。分類依序採用：指定、同商家上次的分類、未分類。
pub async fn insert(c: &mut SqliteConnection, t: &mut Txn) -> Result<()> {
    let side = match t.kind.as_str() {
        "card_purchase" | "card_refund" | "expense" => Some("expense"),
        "income" => Some("income"),
        _ => None,
    };
    if let Some(side) = side {
        if let Some(cat) = &t.category_id {
            let ok: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM categories WHERE id=? AND kind=?)")
                    .bind(cat)
                    .bind(side)
                    .fetch_one(&mut *c)
                    .await?;
            if !ok {
                return invalid("找不到分類，或分類與收支方向不符");
            }
        } else {
            let fallback = if side == "income" {
                "inc-none"
            } else {
                "exp-none"
            };
            let known: Option<String> = if t.merchant_key.is_empty() {
                None
            } else {
                sqlx::query_scalar(
                    "SELECT t.category_id FROM transactions t JOIN categories g ON g.id=t.category_id
                     WHERE t.merchant_key=? AND g.kind=? AND t.category_id NOT IN ('exp-none','inc-none')
                       AND t.status IN ('pending','posted') ORDER BY t.seq DESC LIMIT 1",
                )
                .bind(&t.merchant_key)
                .bind(side)
                .fetch_optional(&mut *c)
                .await?
            };
            t.category_id = Some(known.unwrap_or_else(|| fallback.into()));
        }
    }
    sqlx::query(
        "INSERT INTO transactions (id,kind,account_id,counter_account_id,category_id,amount_minor,fee_minor,currency,
         occurred_at,tz,trade_date,posted_on,merchant,merchant_key,note,reference,related_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&t.id)
    .bind(&t.kind)
    .bind(&t.account_id)
    .bind(&t.counter_account_id)
    .bind(&t.category_id)
    .bind(t.amount_minor)
    .bind(t.fee_minor)
    .bind(&t.currency)
    .bind(&t.occurred_at)
    .bind(&t.tz)
    .bind(&t.trade_date)
    .bind(&t.posted_on)
    .bind(&t.merchant)
    .bind(&t.merchant_key)
    .bind(&t.note)
    .bind(&t.reference)
    .bind(&t.related_id)
    .execute(c)
    .await?;
    Ok(())
}

/// 帳戶或分類，以及借正貸負的金額
type Entry = (Option<String>, Option<String>, i64);

fn entries(t: &Txn) -> Vec<Entry> {
    let (a, f) = (t.amount_minor, t.fee_minor);
    let acct = |n| (Some(t.account_id.clone()), None, n);
    let cat = |n| (None, t.category_id.clone(), n);
    match t.kind.as_str() {
        "card_purchase" | "expense" => vec![cat(a), acct(-a)],
        "card_refund" | "income" => vec![acct(a), cat(-a)],
        _ => {
            let mut v = vec![(t.counter_account_id.clone(), None, a), acct(-(a + f))];
            if f > 0 {
                v.push((None, Some("exp-fee".into()), f));
            }
            v
        }
    }
}

async fn write_entries(
    c: &mut SqliteConnection,
    id: &str,
    posted_on: &str,
    event: Option<&str>,
    lines: &[Entry],
) -> Result<()> {
    for (account, category, amount) in lines {
        sqlx::query("INSERT INTO ledger_entries (transaction_id,account_id,category_id,amount_minor) VALUES (?,?,?,?)")
            .bind(id)
            .bind(account)
            .bind(category)
            .bind(amount)
            .execute(&mut *c)
            .await?;
    }
    sqlx::query(
        "UPDATE transactions SET status='posted', posted_on=?, posted_by_event=? WHERE id=?",
    )
    .bind(posted_on)
    .bind(event)
    .bind(id)
    .execute(c)
    .await?;
    Ok(())
}

/// 待入帳轉為正式入帳
pub async fn post(
    c: &mut SqliteConnection,
    id: &str,
    posted_on: &str,
    event: Option<&str>,
) -> Result<()> {
    check_date(posted_on)?;
    let t = load(c, id).await?;
    if t.status != "pending" {
        return conflict("只有待入帳的交易可以入帳");
    }
    if t.currency != "TWD" {
        return invalid("目前只支援 TWD 入帳，其他幣別會保留待確認");
    }
    write_entries(c, id, posted_on, event, &entries(&t)).await
}

/// 檢查並取得退款的原交易
pub async fn refund_origin(c: &mut SqliteConnection, refund: &Txn, origin: &str) -> Result<Txn> {
    let o = load(c, origin).await?;
    if o.kind != "card_purchase"
        || o.status != "posted"
        || o.reversed_by.is_some()
        || o.account_id != refund.account_id
        || o.currency != refund.currency
    {
        return invalid("退款需關聯同一張卡、已入帳且未沖銷的刷卡交易");
    }
    let used: i64 = sqlx::query_scalar(
        "SELECT ifnull(sum(amount_minor),0) FROM transactions WHERE related_id=? AND kind='card_refund'
         AND status IN ('pending','posted') AND reversed_by IS NULL AND id<>?",
    )
    .bind(origin)
    .bind(&refund.id)
    .fetch_one(c)
    .await?;
    if used + refund.amount_minor > o.amount_minor {
        return invalid("退款總額超過原交易金額");
    }
    Ok(o)
}

/// 建立由系統產生、立即入帳的交易（期初、沖銷、改分類）
async fn derived(
    c: &mut SqliteConnection,
    base: &Txn,
    kind: &str,
    note: &str,
    lines: &[Entry],
) -> Result<String> {
    let mut t = base.clone();
    t.id = random_hex(16);
    t.kind = kind.into();
    t.note = note.into();
    t.reference = None;
    t.related_id = (kind != "opening").then(|| base.id.clone());
    let date = base.posted_on.clone().unwrap_or(base.trade_date.clone());
    insert(c, &mut t).await?;
    write_entries(c, &t.id, &date, None, lines).await?;
    Ok(t.id)
}

pub async fn opening(
    c: &mut SqliteConnection,
    account: &str,
    balance: i64,
    at: &str,
) -> Result<()> {
    if balance == 0 {
        return Ok(());
    }
    if !(-MAX_AMOUNT..=MAX_AMOUNT).contains(&balance) {
        return invalid("期初餘額超過上限");
    }
    let w = parse_when(at)?;
    let base = Txn {
        id: String::new(),
        kind: "opening".into(),
        status: "pending".into(),
        account_id: account.into(),
        counter_account_id: None,
        category_id: Some("equity-opening".into()),
        amount_minor: balance.abs(),
        fee_minor: 0,
        currency: "TWD".into(),
        occurred_at: w.utc,
        tz: w.tz,
        trade_date: w.date,
        posted_on: None,
        merchant: String::new(),
        merchant_key: String::new(),
        note: String::new(),
        reference: None,
        related_id: None,
        reversed_by: None,
        posted_by_event: None,
    };
    let lines = [
        (Some(account.to_owned()), None, balance),
        (None, Some("equity-opening".to_owned()), -balance),
    ];
    derived(c, &base, "opening", "期初餘額", &lines).await?;
    Ok(())
}

/// 沖銷：寫一筆相反的分錄（包含先前改分類的調整），原交易保留
pub async fn reverse(c: &mut SqliteConnection, actor: &str, id: &str) -> Result<String> {
    let t = load(c, id).await?;
    if t.status != "posted" || matches!(t.kind.as_str(), "reversal" | "reclass") {
        return conflict("只有已入帳的原始交易可以沖銷");
    }
    if t.reversed_by.is_some() {
        return conflict("這筆交易已經沖銷過了");
    }
    let refunds: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM transactions WHERE related_id=? AND kind='card_refund'
         AND status IN ('pending','posted') AND reversed_by IS NULL",
    )
    .bind(id)
    .fetch_one(&mut *c)
    .await?;
    if refunds > 0 {
        return conflict("這筆交易有關聯的退款，請先處理退款");
    }
    let lines: Vec<Entry> = sqlx::query_as(
        "SELECT e.account_id, e.category_id, -sum(e.amount_minor) FROM ledger_entries e
         JOIN transactions t ON t.id=e.transaction_id WHERE t.id=?1 OR (t.related_id=?1 AND t.kind='reclass')
         GROUP BY 1,2 HAVING sum(e.amount_minor)<>0",
    )
    .bind(id)
    .fetch_all(&mut *c)
    .await?;
    let rid = derived(c, &t, "reversal", "沖銷", &lines).await?;
    sqlx::query("UPDATE transactions SET reversed_by=? WHERE id=?")
        .bind(&rid)
        .bind(id)
        .execute(&mut *c)
        .await?;
    audit(c, actor, "reverse", id, json!({ "reversal": rid })).await?;
    Ok(rid)
}

/// 改分類：待入帳直接改；已入帳則用一筆調整分錄搬移，不動原分錄
pub async fn reclassify(
    c: &mut SqliteConnection,
    actor: &str,
    id: &str,
    category: &str,
) -> Result<()> {
    let t = load(c, id).await?;
    let Some(old) = t.category_id.clone().filter(|_| {
        matches!(
            t.kind.as_str(),
            "card_purchase" | "card_refund" | "expense" | "income"
        )
    }) else {
        return invalid("這種交易沒有分類");
    };
    if t.reversed_by.is_some() || !matches!(t.status.as_str(), "pending" | "posted") {
        return conflict("這筆交易已失效，不能改分類");
    }
    let same: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM categories a JOIN categories b ON a.kind=b.kind WHERE a.id=? AND b.id=?)",
    )
    .bind(&old)
    .bind(category)
    .fetch_one(&mut *c)
    .await?;
    if !same {
        return invalid("找不到分類，或分類與收支方向不符");
    }
    if old == category {
        return Ok(());
    }
    if t.status == "posted" {
        let sign = if matches!(t.kind.as_str(), "card_purchase" | "expense") {
            1
        } else {
            -1
        };
        let lines = [
            (None, Some(category.to_owned()), sign * t.amount_minor),
            (None, Some(old.clone()), -sign * t.amount_minor),
        ];
        derived(c, &t, "reclass", "更正分類", &lines).await?;
    }
    sqlx::query("UPDATE transactions SET category_id=? WHERE id=?")
        .bind(category)
        .bind(id)
        .execute(&mut *c)
        .await?;
    audit(
        c,
        actor,
        "reclassify",
        id,
        json!({ "from": old, "to": category }),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merchant_ignores_width_case_and_symbols() {
        assert_eq!(merchant_key("ＡＢＣ－Store 1"), "abcstore1");
        assert_eq!(merchant_key("示範 餐廳"), merchant_key("示範餐廳"));
        assert_ne!(merchant_key("示範餐廳"), merchant_key("示範餐廳二店"));
    }

    #[test]
    fn keeps_original_zone_and_trade_date() {
        let w = parse_when("2027-01-02T00:30:00+08:00").unwrap();
        assert_eq!(
            (w.utc.as_str(), w.tz.as_str(), w.date.as_str()),
            ("2027-01-01T16:30:00Z", "+08:00", "2027-01-02")
        );
        assert!(parse_when("2027-01-02").is_err());
        assert!(check_date("2027-02-30").is_err());
        assert!(check_date("2027-2-3").is_err());
    }
}
