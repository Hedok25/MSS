-- 012_external_apis.sql
-- External API catalog (Tasks 1 + 2): endpoints + header templates stored in
-- Postgres, NOT hardcoded in business code. One row per external API kind
-- (proxy_api, wb, ozon, yandex, ...); each API has many endpoints — possibly on
-- DIFFERENT domains via full_url_override — and many header templates
-- (header key + value, with {{token}} / {{secret:<key>}} placeholders resolved
-- at request time by ExternalApiRepository).

CREATE TABLE IF NOT EXISTS external_apis (
  id            BIGSERIAL PRIMARY KEY,
  api_kind      TEXT NOT NULL UNIQUE,            -- 'proxy_api', 'wb', ...
  name          TEXT NOT NULL,                   -- human label
  base_url      TEXT NOT NULL DEFAULT '',        -- external base (scheme auto-added by the repo)
  internal_url  TEXT NOT NULL DEFAULT '',        -- in-network base (optional; preferred when set)
  timeout_ms    INT NOT NULL DEFAULT 15000,
  retries       JSONB NOT NULL DEFAULT '{"max_attempts":3,"base_delay_ms":1000,"max_delay_ms":8000}'::jsonb,
  comment       TEXT NOT NULL DEFAULT '',
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_api_endpoints (
  id                BIGSERIAL PRIMARY KEY,
  api_id            BIGINT NOT NULL REFERENCES external_apis(id) ON DELETE CASCADE,
  code              TEXT NOT NULL,               -- stable slug, e.g. 'auth_me'
  method            TEXT NOT NULL DEFAULT 'GET', -- GET/POST/...
  path              TEXT NOT NULL,               -- '/auth/me'
  full_url_override TEXT,                        -- absolute URL when endpoint lives on another domain
  label             TEXT NOT NULL DEFAULT '',    -- human label
  comment           TEXT NOT NULL DEFAULT '',    -- free-form note
  is_active         BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (api_id, code)
);
CREATE INDEX IF NOT EXISTS idx_external_api_endpoints_api ON external_api_endpoints(api_id);

CREATE TABLE IF NOT EXISTS external_api_headers (
  id           BIGSERIAL PRIMARY KEY,
  api_id       BIGINT NOT NULL REFERENCES external_apis(id) ON DELETE CASCADE,
  header_key   TEXT NOT NULL,                    -- 'Authorization'
  header_value TEXT NOT NULL,                    -- 'Bearer {{token}}' / 'application/json' / '{{secret:wb:token}}'
  is_secret    BOOLEAN NOT NULL DEFAULT false,   -- hints the UI to mask the value
  comment      TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (api_id, header_key)
);
CREATE INDEX IF NOT EXISTS idx_external_api_headers_api ON external_api_headers(api_id);

-- Seed the ProxyAPI catalog. Paths are the canonical /auth/me, /auth/login
-- (Task 3: drop the legacy /api/v1 prefix) + a logs endpoint (Task 6).
-- base_url stays empty here; ExternalApiRepository falls back to the
-- PROXY_API_BASE_URL env var when it is empty (backward compat).
INSERT INTO external_apis (api_kind, name, base_url, internal_url, timeout_ms, retries, comment)
VALUES ('proxy_api', 'ProxyAPI', '', '', 15000,
        '{"max_attempts":3,"base_delay_ms":1000,"max_delay_ms":8000}'::jsonb,
        'Прокси-сервис маркетплейсов: валидация токенов, логин, логи')
ON CONFLICT (api_kind) DO NOTHING;

-- One INSERT...SELECT per row (no JOIN): the proxy_api id is looked up in the
-- FROM clause. ON CONFLICT keeps it idempotent on re-runs.
INSERT INTO external_api_endpoints (api_id, code, method, path, label, comment)
SELECT id, 'auth_me', 'GET', '/auth/me', 'Проверка токена',
       'GET /auth/me — валидация access-токена'
FROM external_apis WHERE api_kind = 'proxy_api'
ON CONFLICT (api_id, code) DO NOTHING;

INSERT INTO external_api_endpoints (api_id, code, method, path, label, comment)
SELECT id, 'auth_login', 'POST', '/auth/login', 'Авторизация',
       'POST /auth/login — логин по email/password, возвращает access_token'
FROM external_apis WHERE api_kind = 'proxy_api'
ON CONFLICT (api_id, code) DO NOTHING;

INSERT INTO external_api_endpoints (api_id, code, method, path, label, comment)
SELECT id, 'logs_list', 'GET', '/logs', 'Логи ProxyAPI',
       'GET /logs?limit=500 — последние логи сервиса'
FROM external_apis WHERE api_kind = 'proxy_api'
ON CONFLICT (api_id, code) DO NOTHING;

INSERT INTO external_api_headers (api_id, header_key, header_value, is_secret, comment)
SELECT id, 'Authorization', 'Bearer {{token}}', true,
       'Bearer access-токен — подставляется в рантайме из oAuth-токена пользователя'
FROM external_apis WHERE api_kind = 'proxy_api'
ON CONFLICT (api_id, header_key) DO NOTHING;

INSERT INTO external_api_headers (api_id, header_key, header_value, is_secret, comment)
SELECT id, 'Accept', 'application/json', false, ''
FROM external_apis WHERE api_kind = 'proxy_api'
ON CONFLICT (api_id, header_key) DO NOTHING;

INSERT INTO external_api_headers (api_id, header_key, header_value, is_secret, comment)
SELECT id, 'Content-Type', 'application/json', false, ''
FROM external_apis WHERE api_kind = 'proxy_api'
ON CONFLICT (api_id, header_key) DO NOTHING;

-- Cron: sync ProxyAPI logs into a Google Sheet every 5 minutes (Task 6).
INSERT INTO schedules (task_name, cron_expression, is_active, payload)
VALUES ('proxyapi:logs-sync', '*/5 * * * *', true, '{}'::jsonb)
ON CONFLICT (task_name) DO NOTHING;
