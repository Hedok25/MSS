-- 004_outbox.sql
-- Replication outbox: every write on Postgres data tables enqueues a row here;
-- the ReplicationService drains it and applies the change to SQLite replicas.

CREATE TABLE IF NOT EXISTS replication_outbox (
  id          BIGSERIAL PRIMARY KEY,
  table_name  TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  operation   TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
  payload     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_unapplied
  ON replication_outbox(id)
  WHERE applied_at IS NULL;
