-- 金額一律是最小單位整數；借方為正、貸方為負
CREATE TABLE accounts (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('asset','liability','income','expense','equity')),
  -- 資產與負債有固定幣別；分類與權益可跨幣別使用
  currency   TEXT,
  archived   INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((kind IN ('asset','liability')) = (currency IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX accounts_name ON accounts(kind, name, ifnull(currency,''));

CREATE TABLE entries (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  date       TEXT NOT NULL,
  currency   TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  reverses   TEXT UNIQUE REFERENCES entries(id),
  posted     INTEGER NOT NULL DEFAULT 0 CHECK (posted IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE postings (
  id         INTEGER PRIMARY KEY,
  entry_id   TEXT NOT NULL REFERENCES entries(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount     INTEGER NOT NULL CHECK (amount <> 0)
) STRICT;
CREATE INDEX postings_entry ON postings(entry_id);
CREATE INDEX postings_account ON postings(account_id);

-- 先寫分錄再過帳；過帳時由資料庫檢查借貸平衡，之後不可更改
CREATE TRIGGER entries_start BEFORE INSERT ON entries WHEN NEW.posted <> 0
BEGIN SELECT RAISE(ABORT, 'entry must start unposted'); END;
CREATE TRIGGER entries_post BEFORE UPDATE ON entries
BEGIN
  SELECT RAISE(ABORT, 'entry is immutable') WHERE OLD.posted = 1 OR NEW.posted <> 1
    OR NEW.seq <> OLD.seq OR NEW.id <> OLD.id OR NEW.date <> OLD.date OR NEW.currency <> OLD.currency
    OR NEW.note <> OLD.note OR NEW.reverses IS NOT OLD.reverses OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'entry is not balanced')
    WHERE (SELECT count(*) < 2 OR sum(amount) <> 0 FROM postings WHERE entry_id = NEW.id);
END;
CREATE TRIGGER entries_keep BEFORE DELETE ON entries
BEGIN SELECT RAISE(ABORT, 'entry is immutable'); END;
CREATE TRIGGER postings_add BEFORE INSERT ON postings
  WHEN (SELECT posted FROM entries WHERE id = NEW.entry_id) = 1
BEGIN SELECT RAISE(ABORT, 'entry is immutable'); END;
CREATE TRIGGER postings_edit BEFORE UPDATE ON postings
BEGIN SELECT RAISE(ABORT, 'posting is immutable'); END;
CREATE TRIGGER postings_keep BEFORE DELETE ON postings
BEGIN SELECT RAISE(ABORT, 'posting is immutable'); END;

CREATE TABLE idempotency (
  key          TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response     TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

INSERT INTO accounts (id, name, kind, currency) VALUES
  ('opening',        '期初餘額', 'equity',  NULL),
  ('cash-twd',       '現金',     'asset',   'TWD'),
  ('exp-food',       '餐飲',     'expense', NULL),
  ('exp-transport',  '交通',     'expense', NULL),
  ('exp-shopping',   '購物',     'expense', NULL),
  ('exp-home',       '居家',     'expense', NULL),
  ('exp-other',      '其他支出', 'expense', NULL),
  ('inc-salary',     '薪資',     'income',  NULL),
  ('inc-other',      '其他收入', 'income',  NULL);
