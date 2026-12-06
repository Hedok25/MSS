-- 009_mp_access_relax.sql
-- Relax user_shop_access.marketplace so it accepts ANY connector id, not just
-- the 3 built-in MPs. The connector registry is the source of truth for which
-- ids are real; the DB only enforces the identifier shape (lowercase, starts
-- with a letter) so a new marketplace can be granted to a manager without a
-- schema change.
--
-- Idempotent: DROP the old IN-list CHECK (PG's default column-constraint name
-- is <table>_<column>_check) then ADD a regex CHECK. Re-runs are safe —
-- DROP IF EXISTS no-ops on the second run, ADD re-creates the same constraint.
-- Applies to every schema (global public via applyMigrations, each struct_<id>
-- via the StructureProvisioner template list).
ALTER TABLE user_shop_access DROP CONSTRAINT IF EXISTS user_shop_access_marketplace_check;
ALTER TABLE user_shop_access ADD CONSTRAINT user_shop_access_marketplace_check
  CHECK (marketplace ~ '^[a-z][a-z0-9_-]*$');
