-- 015_tokens_headers_drop_internal_url.sql
-- Token model refactor + external_apis cleanup.
--
-- 1. mp_tokens.encrypted_value → headers. The column now stores an AES-256-GCM
--    encrypted JSON map of HTTP request headers ({ header_key: header_value })
--    that the user enters in the admin UI. At request time the adapter decrypts
--    this map and sends the headers verbatim — no per-kind credential→header
--    mapping in code (email/password login, client_id/api_key assembly all gone).
--    iv / auth_tag stay (same cipher scheme as encrypted_secrets / gsheets).
-- 2. external_apis.internal_url is removed — base_url is the sole URL source.
--    external_apis.base_url is NOT URL-format-validated (it never was in code;
--    this just drops the redundant internal_url fallback).
ALTER TABLE mp_tokens RENAME COLUMN encrypted_value TO headers;
ALTER TABLE external_apis DROP COLUMN IF EXISTS internal_url;
