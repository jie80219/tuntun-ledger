-- 帳目內容（ct）全部是密文，金鑰只在成員的手機上
CREATE TABLE books (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active', -- active / dissolved
  head_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX books_created ON books (created_at);

CREATE TABLE members (
  book_id TEXT NOT NULL,
  id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  role TEXT NOT NULL, -- owner / member
  status TEXT NOT NULL DEFAULT 'active', -- active / removed
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, id)
);

CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  auth_hash TEXT NOT NULL,
  key_ct TEXT NOT NULL, -- 用邀請碼加密過的帳本金鑰
  expires_at INTEGER NOT NULL,
  used_by TEXT
);
CREATE INDEX invites_book ON invites (book_id);

-- 每筆資料只留最新版；刪除的留一列空內容，離線很久的手機回來也能知道
CREATE TABLE entities (
  book_id TEXT NOT NULL,
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  author_id TEXT NOT NULL,
  ct TEXT NOT NULL,
  PRIMARY KEY (book_id, type, id)
);
CREATE INDEX entities_seq ON entities (book_id, seq);
