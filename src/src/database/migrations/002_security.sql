-- 002_security.sql
-- Encrypted secrets: MP tokens + Google keys, never stored in plain text.

CREATE TABLE IF NOT EXISTS encrypted_secrets (
  id              BIGSERIAL PRIMARY KEY,
  key_name        TEXT NOT NULL UNIQUE,            -- e.g. 'wb:token', 'ozon:api_key'
  encrypted_value TEXT NOT NULL,                   -- AES-256-GCM ciphertext (base64)
  iv              TEXT NOT NULL,                   -- base64 IV
  auth_tag        TEXT NOT NULL,                   -- base64 GCM tag
  updated_by      BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_encrypted_secrets_key ON encrypted_secrets(key_name);
