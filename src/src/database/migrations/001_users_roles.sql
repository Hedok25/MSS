-- 001_users_roles.sql
-- Security & RBAC: roles, users, sessions, API keys, marketplace access.

-- citext is a "trusted" extension (PG13+): any user with CREATE on the current
-- database can install it, no superuser needed. It MUST be created BEFORE the
-- `users` table below, which uses the CITEXT type for `email` — otherwise
-- "type citext does not exist" aborts the whole migration transaction.
-- `IF NOT EXISTS` makes this idempotent on re-runs.
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS roles (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  permissions  JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed the four canonical roles with their default permission set.
INSERT INTO roles (name, permissions)
VALUES
  ('OWNER',    '{"write":true,"delete":true,"manage_users":true,"manage_settings":true,"manage_schedules":true,"view_reports":true,"export_google":true}'::jsonb),
  ('MANAGER',  '{"write":true,"view_reports":true,"export_google":true}'::jsonb),
  ('WAREHOUSE','{"view_reports":true}'::jsonb),
  ('ANALYST',  '{"view_reports":true,"export_google":true}'::jsonb)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  email         CITEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role_id       BIGINT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_valid
  ON refresh_tokens(token_hash)
  WHERE revoked = false;

CREATE TABLE IF NOT EXISTS api_keys (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_hash    TEXT NOT NULL UNIQUE,
  label       TEXT,
  permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_used   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

CREATE TABLE IF NOT EXISTS user_shop_access (
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  marketplace TEXT NOT NULL CHECK (marketplace IN ('wb','ozon','yandex')),
  PRIMARY KEY (user_id, marketplace)
);

-- password_hash, token_hash, key_hash columns are already defined above;
-- this is the only place they should ever appear.
