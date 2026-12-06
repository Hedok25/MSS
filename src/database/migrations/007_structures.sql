-- 007_structures.sql
-- Variant 2: structures registry. One owner can run several structures; each
-- structure owns a private PG schema (struct_<id>) and private SQLite replicas
-- (SQLITE_DIR/<id>/). This table lives in `public` and is SHARED across all
-- structures — it is the registry that maps a structure id to its schema name
-- and per-structure config.
--
-- The default structure (created on first boot by the bootstrap step) maps to
-- the EXISTING `public` business tables, so single-structure deployments keep
-- working unchanged (backward compatible). A second structure gets its own
-- struct_<id> schema, provisioned by StructureProvisioner.

CREATE TABLE IF NOT EXISTS structures (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  slug         TEXT NOT NULL UNIQUE,
  schema_name  TEXT NOT NULL UNIQUE,          -- 'public' for default, 'struct_<id>' otherwise
  config       JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active    BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_structures_active ON structures(id) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS idx_structures_slug ON structures(slug);
