//! 記帳核心：複式分錄、冪等寫入、沖銷。不依賴 HTTP。
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

/// 單筆上限。遠低於 i64 與 JavaScript 安全整數，加總不會失真。
pub const MAX_AMOUNT: i64 = 1_000_000_000_000;
const MIGRATIONS: &[&str] = &[include_str!("../migrations/0001_init.sql")];

#[derive(Debug)]
pub enum Error {
    Invalid(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    Db(rusqlite::Error),
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Db(e)
    }
}
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Serialize)]
pub struct Balance {
    pub currency: String,
    pub amount: i64,
}
#[derive(Serialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub currency: Option<String>,
    pub archived: bool,
    pub balances: Vec<Balance>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewAccount {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub currency: Option<String>,
    /// 借方為正：存款填正數，信用卡欠款填負數
    #[serde(default)]
    pub opening_balance: i64,
    #[serde(default)]
    pub opening_date: Option<String>,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Line {
    pub account_id: String,
    pub amount: i64,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewEntry {
    pub date: String,
    pub currency: String,
    #[serde(default)]
    pub note: String,
    pub lines: Vec<Line>,
}
#[derive(Serialize)]
pub struct Entry {
    pub seq: i64,
    pub id: String,
    pub date: String,
    pub currency: String,
    pub note: String,
    pub reverses: Option<String>,
    pub reversed_by: Option<String>,
    pub lines: Vec<Line>,
}
#[derive(Serialize)]
pub struct Check {
    pub ok: bool,
    pub entries: i64,
    pub bad_entries: i64,
    pub sqlite: String,
}

/// 冪等寫入的結果；replayed 表示沒有重寫，回傳的是第一次的結果
pub struct Written {
    pub body: String,
    pub replayed: bool,
}

pub struct Ledger {
    conn: Connection,
}

impl Ledger {
    pub fn open(path: &Path) -> Result<Self> {
        Self::init(Connection::open(path)?)
    }
    pub fn in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        // synchronous=FULL：WAL 下 NORMAL 可能在斷電時遺失最後幾筆已回應成功的帳
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
             PRAGMA cache_size=-4096; PRAGMA journal_size_limit=8388608;",
        )?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: usize = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > MIGRATIONS.len() {
            return Err(Error::Conflict("資料庫版本比程式新，請更新程式"));
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", i + 1)?;
        }
        tx.commit()?;
        Ok(Self { conn })
    }

    pub fn create_account(&mut self, key: &str, new: &NewAccount) -> Result<Written> {
        self.once(key, "account", new, |tx| {
            let name = new.name.trim();
            if name.is_empty() || name.chars().count() > 50 {
                return Err(Error::Invalid("名稱需為 1 到 50 個字"));
            }
            let real = matches!(new.kind.as_str(), "asset" | "liability");
            if !real && !matches!(new.kind.as_str(), "income" | "expense") {
                return Err(Error::Invalid("帳戶類型不正確"));
            }
            match &new.currency {
                Some(c) if real => valid_currency(c)?,
                None if !real => {}
                _ => return Err(Error::Invalid("資產與負債必須有幣別，分類則不可指定幣別")),
            }
            if !real && new.opening_balance != 0 {
                return Err(Error::Invalid("分類不能有期初餘額"));
            }
            let dup: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM accounts WHERE kind=?1 AND name=?2 AND currency IS ?3)",
                params![new.kind, name, new.currency],
                |r| r.get(0),
            )?;
            if dup {
                return Err(Error::Conflict("已有同名的帳戶或分類"));
            }
            let id = new_id(tx)?;
            tx.execute(
                "INSERT INTO accounts (id,name,kind,currency) VALUES (?1,?2,?3,?4)",
                params![id, name, new.kind, new.currency],
            )?;
            if new.opening_balance != 0 {
                let date = new
                    .opening_date
                    .clone()
                    .ok_or(Error::Invalid("期初餘額需要日期"))?;
                let amount = new.opening_balance;
                valid_amount(amount)?;
                let entry = NewEntry {
                    date,
                    currency: new.currency.clone().unwrap_or_default(),
                    note: "期初餘額".into(),
                    lines: vec![
                        Line {
                            account_id: id.clone(),
                            amount,
                        },
                        Line {
                            account_id: "opening".into(),
                            amount: -amount,
                        },
                    ],
                };
                insert_entry(tx, &entry, None)?;
            }
            Ok(serde_json::json!({ "id": id }))
        })
    }

    pub fn create_entry(&mut self, key: &str, new: &NewEntry) -> Result<Written> {
        self.once(key, "entry", new, |tx| {
            let id = insert_entry(tx, new, None)?;
            Ok(serde_json::json!({ "id": id }))
        })
    }

    /// 帳目不可修改或刪除；要更正就寫一筆相反的分錄
    pub fn reverse(&mut self, key: &str, id: &str) -> Result<Written> {
        self.once(key, "reverse", &id, |tx| {
            let old = load_entries(tx, "WHERE e.id = ?1", params![id])?
                .pop()
                .ok_or(Error::NotFound("找不到這筆帳"))?;
            if old.reverses.is_some() {
                return Err(Error::Conflict("沖銷紀錄不能再沖銷"));
            }
            if old.reversed_by.is_some() {
                return Err(Error::Conflict("這筆帳已經沖銷過了"));
            }
            let entry = NewEntry {
                date: old.date,
                currency: old.currency,
                note: old.note,
                lines: old
                    .lines
                    .into_iter()
                    .map(|l| Line {
                        amount: -l.amount,
                        ..l
                    })
                    .collect(),
            };
            let id = insert_entry(tx, &entry, Some(id))?;
            Ok(serde_json::json!({ "id": id }))
        })
    }

    pub fn accounts(&self) -> Result<Vec<Account>> {
        let mut out: Vec<Account> = self
            .conn
            .prepare(
                "SELECT id,name,kind,currency,archived FROM accounts ORDER BY created_at, rowid",
            )?
            .query_map([], |r| {
                Ok(Account {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    currency: r.get(3)?,
                    archived: r.get(4)?,
                    balances: vec![],
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut q = self.conn.prepare(
            "SELECT p.account_id, e.currency, sum(p.amount) FROM postings p
             JOIN entries e ON e.id = p.entry_id GROUP BY 1, 2 ORDER BY 1, 2",
        )?;
        let mut rows = q.query([])?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            if let Some(a) = out.iter_mut().find(|a| a.id == id) {
                a.balances.push(Balance {
                    currency: r.get(1)?,
                    amount: r.get(2)?,
                });
            }
        }
        Ok(out)
    }

    /// 新到舊；before 傳上一頁最後一筆的 seq
    pub fn entries(&self, before: Option<i64>, limit: u32) -> Result<Vec<Entry>> {
        load_entries(
            &self.conn,
            "WHERE e.seq < ?1 ORDER BY e.seq DESC LIMIT ?2",
            params![before.unwrap_or(i64::MAX), limit.clamp(1, 200)],
        )
    }

    pub fn check(&self) -> Result<Check> {
        let sqlite: String = self
            .conn
            .query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
        let (entries, bad_entries) = self.conn.query_row(
            "SELECT count(*), ifnull(sum(posted = 0 OR n < 2 OR total <> 0), 0) FROM
             (SELECT e.posted, count(p.id) n, ifnull(sum(p.amount), 1) total
              FROM entries e LEFT JOIN postings p ON p.entry_id = e.id GROUP BY e.id)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(Check {
            ok: sqlite == "ok" && bad_entries == 0,
            entries,
            bad_entries,
            sqlite,
        })
    }

    /// 寫入與冪等紀錄在同一個交易：失敗時兩者都不會留下，可用同一把 key 重試
    fn once<B: Serialize>(
        &mut self,
        key: &str,
        op: &str,
        body: &B,
        write: impl FnOnce(&Transaction) -> Result<serde_json::Value>,
    ) -> Result<Written> {
        if key.len() < 16 || key.len() > 100 || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::Invalid(
                "Idempotency-Key 需為 16 到 100 個英數字或符號",
            ));
        }
        let json = serde_json::to_string(body).map_err(|_| Error::Invalid("內容格式不正確"))?;
        let hash = hex(&Sha256::digest(format!("{op}\n{json}")));
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let seen: Option<(String, String)> = tx
            .query_row(
                "SELECT request_hash, response FROM idempotency WHERE key = ?1",
                [key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((old, body)) = seen {
            return if old == hash {
                Ok(Written {
                    body,
                    replayed: true,
                })
            } else {
                Err(Error::Conflict("這個 Idempotency-Key 已用於不同的內容"))
            };
        }
        let body = write(&tx)?.to_string();
        tx.execute(
            "INSERT INTO idempotency (key, request_hash, response) VALUES (?1,?2,?3)",
            params![key, hash, body],
        )?;
        tx.commit()?;
        Ok(Written {
            body,
            replayed: false,
        })
    }
}

/// 線上備份：服務執行中也能取得一致的快照
pub fn backup(from: &Path, to: &Path) -> Result<()> {
    if to.exists() {
        return Err(Error::Conflict("備份檔已存在，不會覆寫"));
    }
    let src = Connection::open_with_flags(from, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut dst = Connection::open(to)?;
    rusqlite::backup::Backup::new(&src, &mut dst)?.run_to_completion(
        256,
        std::time::Duration::from_millis(5),
        None,
    )?;
    Ok(())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn insert_entry(tx: &Transaction, new: &NewEntry, reverses: Option<&str>) -> Result<String> {
    valid_currency(&new.currency)?;
    let date_ok: bool = tx.query_row("SELECT date(?1) IS ?1", [&new.date], |r| r.get(0))?;
    if !date_ok || new.date.len() != 10 {
        return Err(Error::Invalid("日期格式需為 YYYY-MM-DD"));
    }
    if new.note.chars().count() > 500 {
        return Err(Error::Invalid("備註最多 500 個字"));
    }
    if new.lines.len() < 2 || new.lines.len() > 50 {
        return Err(Error::Invalid("分錄需為 2 到 50 行"));
    }
    let mut sum = 0i64;
    for line in &new.lines {
        valid_amount(line.amount)?;
        sum += line.amount; // 50 × MAX_AMOUNT，不會溢位
        let (currency, archived): (Option<String>, bool) = tx
            .query_row(
                "SELECT currency, archived FROM accounts WHERE id = ?1",
                [&line.account_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or(Error::Invalid("找不到帳戶或分類"))?;
        if currency.is_some_and(|c| c != new.currency) {
            return Err(Error::Invalid("帳戶幣別和這筆帳不同"));
        }
        if archived && reverses.is_none() {
            return Err(Error::Invalid("帳戶已封存"));
        }
    }
    if sum != 0 {
        return Err(Error::Invalid("借貸不平衡"));
    }
    let id = new_id(tx)?;
    tx.execute(
        "INSERT INTO entries (id,date,currency,note,reverses) VALUES (?1,?2,?3,?4,?5)",
        params![id, new.date, new.currency, new.note, reverses],
    )?;
    for line in &new.lines {
        tx.execute(
            "INSERT INTO postings (entry_id,account_id,amount) VALUES (?1,?2,?3)",
            params![id, line.account_id, line.amount],
        )?;
    }
    tx.execute("UPDATE entries SET posted = 1 WHERE id = ?1", [&id])?;
    Ok(id)
}

fn load_entries(c: &Connection, tail: &str, p: impl rusqlite::Params) -> Result<Vec<Entry>> {
    let sql = format!(
        "SELECT e.seq,e.id,e.date,e.currency,e.note,e.reverses,
         (SELECT id FROM entries r WHERE r.reverses = e.id) FROM entries e {tail}"
    );
    let mut out: Vec<Entry> = c
        .prepare(&sql)?
        .query_map(p, |r| {
            Ok(Entry {
                seq: r.get(0)?,
                id: r.get(1)?,
                date: r.get(2)?,
                currency: r.get(3)?,
                note: r.get(4)?,
                reverses: r.get(5)?,
                reversed_by: r.get(6)?,
                lines: vec![],
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut q =
        c.prepare("SELECT account_id, amount FROM postings WHERE entry_id = ?1 ORDER BY id")?;
    for e in &mut out {
        e.lines = q
            .query_map([&e.id], |r| {
                Ok(Line {
                    account_id: r.get(0)?,
                    amount: r.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
    }
    Ok(out)
}

fn new_id(tx: &Transaction) -> Result<String> {
    Ok(tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?)
}
fn valid_currency(c: &str) -> Result<()> {
    if c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()) {
        Ok(())
    } else {
        Err(Error::Invalid("幣別需為 3 個大寫字母"))
    }
}
fn valid_amount(a: i64) -> Result<()> {
    if a != 0 && (-MAX_AMOUNT..=MAX_AMOUNT).contains(&a) {
        Ok(())
    } else {
        Err(Error::Invalid("金額不可為 0，且不可超過上限"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn database_itself_rejects_unbalanced_and_edited_entries() {
        let l = Ledger::in_memory().unwrap();
        l.conn
            .execute_batch(
                "INSERT INTO entries (id,date,currency) VALUES ('x','2027-01-01','TWD');
                 INSERT INTO postings (entry_id,account_id,amount) VALUES ('x','cash-twd',-100),('x','exp-food',99);",
            )
            .unwrap();
        let post = "UPDATE entries SET posted=1 WHERE id='x'";
        assert!(l.conn.execute_batch(post).is_err());
        assert!(!l.check().unwrap().ok, "未過帳的分錄要被查出來");
        l.conn
            .execute_batch(
                "INSERT INTO postings (entry_id,account_id,amount) VALUES ('x','exp-food',1)",
            )
            .unwrap();
        l.conn.execute_batch(post).unwrap();
        assert!(l.check().unwrap().ok);
        for sql in [
            "UPDATE entries SET note='改' WHERE id='x'",
            "DELETE FROM entries",
            "UPDATE postings SET amount=5",
            "DELETE FROM postings",
            "INSERT INTO postings (entry_id,account_id,amount) VALUES ('x','exp-food',1)",
        ] {
            assert!(l.conn.execute_batch(sql).is_err(), "{sql}");
        }
    }
}
