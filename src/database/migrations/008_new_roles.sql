-- 008_new_roles.sql
-- Add ADMIN, DIRECTOR, GUEST roles (OWNER/MANAGER/WAREHOUSE/ANALYST are seeded
-- by 001_users_roles.sql). These are the assignable roles shown in the admin
-- "add user" form; OWNER stays bootstrap-only.
--
-- Idempotent (ON CONFLICT DO NOTHING): safe to re-run and safe on DBs where
-- 001 already ran. Applies to every schema — global `public` via applyMigrations
-- at boot, and each `struct_<id>` via the StructureProvisioner template list.
INSERT INTO roles (name, permissions)
VALUES
  ('ADMIN',    '{"write":true,"delete":true,"manage_users":true,"manage_settings":true,"manage_schedules":true,"view_reports":true,"export_google":true}'::jsonb),
  ('DIRECTOR', '{"view_reports":true,"export_google":true}'::jsonb),
  ('GUEST',    '{"view_reports":true}'::jsonb)
ON CONFLICT (name) DO NOTHING;
