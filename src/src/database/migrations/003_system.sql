-- 003_system.sql
-- Core system tables: migrations tracker, job queue + dead-letter, logs,
-- settings, update flags, schedules, table registry, audit log, MP errors.

-- Migrations tracker — applied once, before everything else (see migrate.ts).
CREATE TABLE IF NOT EXISTS migrations (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================================================
-- Job queue (Postgres-backed, FOR UPDATE SKIP LOCKED)
-- =========================================================
CREATE TABLE IF NOT EXISTS job_queue (
  id            BIGSERIAL PRIMARY KEY,
  task_name     TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'PENDING'
                CHECK (status IN ('PENDING','RUNNING','DONE','FAILED')),
  attempts      INT NOT NULL DEFAULT 0,
  max_attempts  INT NOT NULL DEFAULT 5,
  scheduled_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  locked_by     TEXT,
  locked_until  TIMESTAMPTZ,
  error         TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_queue_claim
  ON job_queue(scheduled_at)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_job_queue_stuck
  ON job_queue(locked_until)
  WHERE status = 'RUNNING';

CREATE TABLE IF NOT EXISTS job_dead_letter (
  id            BIGSERIAL PRIMARY KEY,
  task_name     TEXT NOT NULL,
  payload       JSONB NOT NULL,
  attempts      INT NOT NULL,
  error         TEXT,
  moved_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  original_id   BIGINT
);

-- =========================================================
-- Logs (structured mirror for the admin panel; Pino still writes stdout)
-- =========================================================
CREATE TABLE IF NOT EXISTS logs (
  id          BIGSERIAL PRIMARY KEY,
  level       TEXT NOT NULL,
  module      TEXT,
  message     TEXT NOT NULL,
  context     JSONB,
  request_id  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_logs_time ON logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_level ON logs(level);

-- =========================================================
-- Settings (single-tenant)
-- =========================================================
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================================================
-- Update flags — frontend polls these to know when a table changed
-- =========================================================
CREATE TABLE IF NOT EXISTS update_flags (
  table_name  TEXT PRIMARY KEY,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_op     TEXT NOT NULL DEFAULT 'INIT'
);

-- =========================================================
-- Schedules (dynamic cron, editable from the admin panel)
-- =========================================================
CREATE TABLE IF NOT EXISTS schedules (
  id              BIGSERIAL PRIMARY KEY,
  task_name       TEXT NOT NULL UNIQUE,
  cron_expression TEXT NOT NULL,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_run_at     TIMESTAMPTZ,
  last_status     TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cron_format CHECK (cron_expression <> '')
);

-- Seed sensible defaults for the recurring background tasks.
INSERT INTO schedules (task_name, cron_expression, is_active, payload)
VALUES
  ('mp:wb:fetch',        '*/15 * * * *', true, '{"marketplace":"wb"}'::jsonb),
  ('mp:ozon:fetch',      '*/15 * * * *', true, '{"marketplace":"ozon"}'::jsonb),
  ('mp:yandex:fetch',    '*/15 * * * *', true, '{"marketplace":"yandex"}'::jsonb),
  ('agg:sales',          '0 1 * * *',    true, '{}'::jsonb),
  ('agg:stocks',         '0 2 * * *',    true, '{}'::jsonb),
  ('agg:finance',        '0 3 * * *',    true, '{}'::jsonb),
  ('replication:refresh','0 */6 * * *',  true, '{}'::jsonb),
  ('backup:daily',       '0 4 * * *',    true, '{}'::jsonb)
ON CONFLICT (task_name) DO NOTHING;

-- =========================================================
-- Table registry (dynamic CRUD endpoint metadata)
-- =========================================================
CREATE TABLE IF NOT EXISTS table_registry (
  id            BIGSERIAL PRIMARY KEY,
  table_name    TEXT NOT NULL UNIQUE,
  marketplace   TEXT CHECK (marketplace IN ('wb','ozon','yandex') OR marketplace IS NULL),
  branch        TEXT NOT NULL DEFAULT 'default',
  pattern       TEXT,
  unique_keys   TEXT[] NOT NULL DEFAULT '{}',
  config        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================================================
-- CRUD audit log (who changed what)
-- =========================================================
CREATE TABLE IF NOT EXISTS crud_audit_log (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT REFERENCES users(id) ON DELETE SET NULL,
  table_name  TEXT NOT NULL,
  record_id   TEXT,
  operation   TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
  before      JSONB,
  after       JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON crud_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user ON crud_audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_table ON crud_audit_log(table_name);

-- =========================================================
-- Errors from marketplace calls and Google sync
-- =========================================================
CREATE TABLE IF NOT EXISTS mp_errors (
  id          BIGSERIAL PRIMARY KEY,
  marketplace TEXT NOT NULL CHECK (marketplace IN ('wb','ozon','yandex')),
  endpoint    TEXT,
  status_code INT,
  message     TEXT NOT NULL,
  payload     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_errors_time ON mp_errors(created_at DESC);

CREATE TABLE IF NOT EXISTS google_sync_errors (
  id          BIGSERIAL PRIMARY KEY,
  sheet_id    TEXT,
  range       TEXT,
  message     TEXT NOT NULL,
  payload     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_google_errors_time ON google_sync_errors(created_at DESC);
