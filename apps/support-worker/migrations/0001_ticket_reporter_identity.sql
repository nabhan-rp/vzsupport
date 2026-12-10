ALTER TABLE tickets
  ADD COLUMN reporter_type TEXT NOT NULL DEFAULT 'public'
  CHECK (reporter_type IN ('public', 'vz_account'));

ALTER TABLE tickets
  ADD COLUMN vz_user_sub TEXT DEFAULT NULL;

ALTER TABLE tickets
  ADD COLUMN vz_username TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_tickets_vz_user_sub_created_at
  ON tickets (vz_user_sub, created_at DESC);