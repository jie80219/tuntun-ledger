-- 通知收件匣：捷徑在背景送來的付款通知，收到就用手機的公鑰加密，取走後刪除
CREATE TABLE inboxes (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL, -- 手機取件用
  code_hash TEXT NOT NULL UNIQUE, -- 捷徑投遞用，只能送不能讀
  pub TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX inboxes_created ON inboxes (created_at);

CREATE TABLE notes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  ct TEXT NOT NULL
);
CREATE INDEX notes_inbox ON notes (inbox_id, seq);
CREATE INDEX notes_at ON notes (at);
