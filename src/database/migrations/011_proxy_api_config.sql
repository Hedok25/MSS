-- 011_proxy_api_config.sql
-- ProxyAPI runtime configuration lives in the existing `settings` table under
-- key 'proxy_api' (JSONB). URLs (external/internal), request timeout, retry
-- parameters, auth-header shape and the scope→access_type mapping are all
-- editable at runtime via the admin API (PUT /api/v1/admin/config/proxy-api) or
-- directly in the DB — NO hardcoding in business code.
--
-- AppConfigService reads this row (with a 60s cache) and normalises it against
-- structural defaults. When external_url is empty the loader falls back to the
-- PROXY_API_BASE_URL env var (backward compat for deployments that still set it
-- instead of editing the settings row). ProxyApiClient + ProxyApiTokenValidator
-- consume the resolved config and never read env / hardcode these values.
INSERT INTO settings (key, value, updated_by)
VALUES ('proxy_api', '{
  "external_url": "",
  "internal_url": "",
  "timeout_ms": 15000,
  "retries": { "max_attempts": 3, "base_delay_ms": 1000, "max_delay_ms": 8000 },
  "auth_header_key": "Authorization",
  "auth_header_prefix": "Bearer ",
  "auth_me_path": "/api/v1/auth/me",
  "auth_login_path": "/api/v1/auth/login",
  "scope_access_map": {
    "read_scope": "proxy:read",
    "write_scope": "proxy:write",
    "read_tier": "read",
    "read_write_tier": "read-write",
    "none_tier": "none"
  }
}'::jsonb, NULL)
ON CONFLICT (key) DO NOTHING;
