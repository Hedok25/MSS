-- 013_gsheets.sql
-- Google Sheets configuration (Tasks 4 + 5): service-account credentials,
-- tracked sheets and named ranges — all stored in Postgres (NOT in files).
--
--  - gsheets_service_accounts: encrypted service-account JSON, looked up by
--    a stable `unique_key` (e.g. 'default'). GoogleSheetsClient loads + caches
--    the auth client per account_id.
--  - gsheets_sheets: one row per spreadsheet/tab we touch — spreadsheet_id +
--    sheet_name + a `unique_key` business code resolves by (e.g. 'proxyapi_logs').
--  - gsheets_ranges: "named ranges" à la Excel — a stable `unique_key` maps to
--    an A1 range (e.g. 'A1:Z501') or a Sheets named range, scoped to a sheet.

CREATE TABLE IF NOT EXISTS gsheets_service_accounts (
  id              BIGSERIAL PRIMARY KEY,
  unique_key      TEXT NOT NULL UNIQUE,          -- 'default', 'kpi-bot', ...
  name            TEXT NOT NULL,                 -- human label
  encrypted_value TEXT NOT NULL,                 -- AES-256-GCM ciphertext of the service-account JSON
  iv              TEXT NOT NULL,
  auth_tag        TEXT NOT NULL,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gsheets_sheets (
  id             BIGSERIAL PRIMARY KEY,
  account_id     BIGINT NOT NULL REFERENCES gsheets_service_accounts(id) ON DELETE CASCADE,
  unique_key     TEXT NOT NULL UNIQUE,          -- 'proxyapi_logs', 'kpi', ...
  spreadsheet_id TEXT NOT NULL,                 -- the Google Spreadsheet ID
  sheet_id       BIGINT,                        -- numeric tab id (optional)
  sheet_name     TEXT NOT NULL,                 -- tab title, e.g. 'Logs'
  name           TEXT NOT NULL,                 -- human label "for yourself"
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gsheets_ranges (
  id          BIGSERIAL PRIMARY KEY,
  sheet_id    BIGINT NOT NULL REFERENCES gsheets_sheets(id) ON DELETE CASCADE,
  unique_key  TEXT NOT NULL UNIQUE,             -- 'logs_all', 'kpi_header', ...
  range       TEXT NOT NULL,                    -- 'A1:Z501' or a Sheets named range
  name        TEXT NOT NULL,                    -- human label "for yourself"
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
