-- 金額一律是最小貨幣單位的整數；分錄借方為正、貸方為負。時間存 UTC。
CREATE TABLE meta (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL
) STRICT;
INSERT INTO meta VALUES (1, 0);

CREATE TABLE accounts (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  type       TEXT NOT NULL CHECK (type IN ('bank','cash','card','investment')),
  currency   TEXT NOT NULL DEFAULT 'TWD',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
) STRICT;

CREATE TABLE categories (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income','equity')),
  UNIQUE (kind, name)
) STRICT;
INSERT INTO categories (id, name, kind) VALUES
  ('exp-food','餐飲','expense'), ('exp-transport','交通','expense'), ('exp-shopping','購物','expense'),
  ('exp-home','居家','expense'), ('exp-health','醫療','expense'), ('exp-fun','娛樂','expense'),
  ('exp-fee','手續費','expense'), ('exp-none','未分類支出','expense'),
  ('inc-salary','薪資','income'), ('inc-none','其他收入','income'), ('equity-opening','期初權益','equity');

CREATE TABLE source_events (
  id            TEXT PRIMARY KEY,
  source        TEXT NOT NULL CHECK (source IN ('shortcut','csv','manual')),
  connection_id TEXT NOT NULL,
  account_id    TEXT REFERENCES accounts(id),
  external_id   TEXT NOT NULL,
  has_formal_id INTEGER NOT NULL CHECK (has_formal_id IN (0,1)),
  file_hash     TEXT,
  payload       TEXT NOT NULL,
  payload_hash  TEXT NOT NULL,
  received_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
) STRICT;
CREATE UNIQUE INDEX source_events_once ON source_events (source, connection_id, ifnull(account_id,''), external_id);

CREATE TABLE transactions (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  id                 TEXT NOT NULL UNIQUE,
  kind               TEXT NOT NULL CHECK (kind IN ('opening','card_purchase','card_refund','card_payment','expense',
                       'income','transfer','withdrawal','reversal','reclass')),
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','posted','cancelled','merged')),
  account_id         TEXT NOT NULL REFERENCES accounts(id),
  counter_account_id TEXT REFERENCES accounts(id),
  category_id        TEXT REFERENCES categories(id),
  amount_minor       INTEGER NOT NULL CHECK (amount_minor > 0),
  fee_minor          INTEGER NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  currency           TEXT NOT NULL,
  occurred_at        TEXT NOT NULL,
  tz                 TEXT NOT NULL,
  trade_date         TEXT NOT NULL,
  posted_on          TEXT,
  merchant           TEXT NOT NULL DEFAULT '',
  merchant_key       TEXT NOT NULL DEFAULT '',
  note               TEXT NOT NULL DEFAULT '',
  reference          TEXT,
  related_id         TEXT REFERENCES transactions(id),
  reversed_by        TEXT REFERENCES transactions(id),
  merged_into        TEXT REFERENCES transactions(id),
  posted_by_event    TEXT REFERENCES source_events(id),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (status <> 'posted' OR (posted_on IS NOT NULL AND currency = 'TWD'))
) STRICT;
CREATE INDEX transactions_match ON transactions (account_id, amount_minor, occurred_at);
CREATE INDEX transactions_reference ON transactions (reference) WHERE reference IS NOT NULL;
CREATE INDEX transactions_time ON transactions (occurred_at, seq);
CREATE INDEX transactions_merchant ON transactions (merchant_key, seq);
CREATE INDEX transactions_related ON transactions (related_id) WHERE related_id IS NOT NULL;

CREATE TABLE ledger_entries (
  id             INTEGER PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  account_id     TEXT REFERENCES accounts(id),
  category_id    TEXT REFERENCES categories(id),
  amount_minor   INTEGER NOT NULL CHECK (amount_minor <> 0),
  CHECK ((account_id IS NULL) <> (category_id IS NULL))
) STRICT;
CREATE INDEX ledger_entries_tx ON ledger_entries (transaction_id);
CREATE INDEX ledger_entries_account ON ledger_entries (account_id);

-- 先寫待入帳交易與分錄，再轉為已入帳；由資料庫檢查借貸平衡，之後金額與分錄不可更改
CREATE TRIGGER tx_insert BEFORE INSERT ON transactions WHEN NEW.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'transaction must start pending'); END;
CREATE TRIGGER tx_post BEFORE UPDATE ON transactions WHEN OLD.status <> 'posted' AND NEW.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'entries are not balanced')
  WHERE (SELECT count(*) < 2 OR sum(amount_minor) <> 0 FROM ledger_entries WHERE transaction_id = NEW.id); END;
CREATE TRIGGER tx_posted BEFORE UPDATE ON transactions WHEN OLD.status <> 'pending' AND
  (NEW.status <> OLD.status OR NEW.kind <> OLD.kind OR NEW.account_id <> OLD.account_id OR NEW.amount_minor <> OLD.amount_minor
   OR NEW.fee_minor <> OLD.fee_minor OR NEW.currency <> OLD.currency OR NEW.posted_on IS NOT OLD.posted_on
   OR NEW.counter_account_id IS NOT OLD.counter_account_id OR (OLD.reversed_by IS NOT NULL AND NEW.reversed_by IS NOT OLD.reversed_by))
BEGIN SELECT RAISE(ABORT, 'posted transaction is immutable'); END;
CREATE TRIGGER tx_delete BEFORE DELETE ON transactions
BEGIN SELECT RAISE(ABORT, 'transactions cannot be deleted'); END;
CREATE TRIGGER entry_insert BEFORE INSERT ON ledger_entries
  WHEN (SELECT status FROM transactions WHERE id = NEW.transaction_id) <> 'pending'
BEGIN SELECT RAISE(ABORT, 'entries are immutable'); END;
CREATE TRIGGER entry_update BEFORE UPDATE ON ledger_entries BEGIN SELECT RAISE(ABORT, 'entries are immutable'); END;
CREATE TRIGGER entry_delete BEFORE DELETE ON ledger_entries BEGIN SELECT RAISE(ABORT, 'entries are immutable'); END;

CREATE TABLE transaction_sources (
  source_event_id TEXT PRIMARY KEY REFERENCES source_events(id),
  transaction_id  TEXT NOT NULL REFERENCES transactions(id),
  matched_by      TEXT NOT NULL CHECK (matched_by IN ('origin','auto','user'))
) STRICT;
CREATE INDEX transaction_sources_tx ON transaction_sources (transaction_id);

CREATE TABLE review_tasks (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL CHECK (type IN ('match','refund','incomplete','currency','balance_diff')),
  transaction_id  TEXT REFERENCES transactions(id),
  source_event_id TEXT REFERENCES source_events(id),
  account_id      TEXT REFERENCES accounts(id),
  detail          TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  resolved_at     TEXT
) STRICT;
CREATE INDEX review_tasks_tx ON review_tasks (transaction_id, status);

CREATE TABLE balance_snapshots (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  balance_minor INTEGER NOT NULL,
  ledger_minor  INTEGER NOT NULL,
  as_of         TEXT NOT NULL,
  source        TEXT NOT NULL DEFAULT 'manual',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
) STRICT;
CREATE INDEX balance_snapshots_account ON balance_snapshots (account_id, as_of);

CREATE TABLE imports (
  id         TEXT PRIMARY KEY,
  file_hash  TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','done')),
  revision   INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
) STRICT;
CREATE TABLE import_rows (
  import_id  TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  line       INTEGER NOT NULL,
  class      TEXT NOT NULL CHECK (class IN ('new','match','duplicate','review','error')),
  reason     TEXT NOT NULL,
  payload    TEXT NOT NULL,
  match_id   TEXT,
  candidates TEXT NOT NULL DEFAULT '[]',
  done       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (import_id, line)
) STRICT, WITHOUT ROWID;

CREATE TABLE idempotency_keys (
  actor        TEXT NOT NULL,
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status       INTEGER NOT NULL,
  response     TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (actor, key)
) STRICT;

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  detail     TEXT NOT NULL
) STRICT;
CREATE INDEX audit_log_entity ON audit_log (entity_id);
CREATE TRIGGER audit_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append only'); END;
CREATE TRIGGER audit_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append only'); END;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
) STRICT;
CREATE TABLE devices (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  last_used_at TEXT,
  revoked_at   TEXT
) STRICT;
