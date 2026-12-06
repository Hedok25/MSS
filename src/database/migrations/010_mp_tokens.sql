-- 010_mp_tokens.sql
-- Unified token store: every marketplace / proxyAPI token lives in ONE place so
-- the admin UI, the adapters, and the validity cron all read a single table.
--
-- kind:
--   proxy_api   token to access the proxyAPI microservice. credential_fields
--               (encrypted) holds {email, password, token?}; the token is
--               auto-obtained from PROXY_API_BASE_URL/api/v1/auth/login when
--               missing/expired and stored back here.
--   wb/ozon/yandex  MP access tokens. May be MULTIPLE per MP, for different
--               access_branch (WB statistics vs suppliers; Ozon fbo vs fbs)
--               and access_type (Ozon 'api_key' vs 'client_credentials').
--   wb_temp/ozon_temp/yandex_temp  short-lived tokens obtained from an MP API
--               for other branches; is_temporary=true, hidden from the UI.
--
-- The credential payload is AES-256-GCM encrypted (encrypted_value/iv/auth_tag,
-- same scheme as encrypted_secrets). Metadata (kind, branch, type, expiry,
-- is_valid) stays plaintext so the UI/cron can filter and sort without decrypting.
CREATE TABLE IF NOT EXISTS mp_tokens (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            TEXT NOT NULL CHECK (kind IN ('proxy_api','wb','ozon','yandex','wb_temp','ozon_temp','yandex_temp')),
  connector_id    TEXT,
  label           TEXT NOT NULL,
  access_branch   TEXT,
  access_type     TEXT,
  encrypted_value TEXT NOT NULL,
  iv              TEXT NOT NULL,
  auth_tag        TEXT NOT NULL,
  expires_at      TIMESTAMPTZ,
  is_valid        BOOLEAN NOT NULL DEFAULT true,
  last_checked_at TIMESTAMPTZ,
  is_temporary    BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT
);
CREATE INDEX IF NOT EXISTS idx_mp_tokens_connector ON mp_tokens(connector_id) WHERE connector_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mp_tokens_kind ON mp_tokens(kind);

-- Cron: validate tokens every 30 minutes. The handler calls each MP's API with
-- the token and flips is_valid based on the 401/200 result; tokens expiring in
-- <7 days are surfaced red in the UI.
INSERT INTO schedules (task_name, cron_expression, is_active, payload)
VALUES ('tokens:check', '*/30 * * * *', true, '{}'::jsonb)
ON CONFLICT (task_name) DO NOTHING;
