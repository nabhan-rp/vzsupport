CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_name TEXT NOT NULL,
  reporter_email TEXT,
  reporter_type TEXT NOT NULL DEFAULT 'public' CHECK (reporter_type IN ('public', 'vz_account')),
  vz_user_sub TEXT DEFAULT NULL,
  vz_username TEXT DEFAULT NULL,
  category TEXT,
  target_url TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tickets_created_at
  ON tickets (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tickets_status_created_at
  ON tickets (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tickets_vz_user_sub_created_at
  ON tickets (vz_user_sub, created_at DESC);
