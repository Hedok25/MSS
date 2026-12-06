/**
 * StructureProvisioner — creates a structure's private PG schema and applies the
 * template migrations to it (Variant 2: schema-per-structure).
 *
 * For each new structure:
 *   1. `CREATE SCHEMA IF NOT EXISTS struct_<id>`
 *   2. `CREATE TABLE struct_<id>.structure_migrations` (per-schema migration log)
 *   3. Apply every template migration (001..010, excluding 007) with
 *      `search_path = struct_<id>, public` so the business tables are created
 *      inside the structure's schema.
 *
 * The default structure (schema_name='public') is NOT provisioned here — its
 * tables come from the global migrations (`applyMigrations` in index.ts), which
 * keeps single-structure deployments backward compatible.
 *
 * Template list excludes 007_structures.sql (the shared registry, lives in
 * `public` only) — it must not be duplicated per structure.
 *
 * NOTE (PG-side): exercised only when PG is reachable; needs a running PG
 * instance to integration-test.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { postgres } from '../../database/PostgresManager.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('StructureProvisioner');

const __dirname = dirname(fileURLToPath(import.meta.url));
// dist/core/structure/ -> ../../database/migrations -> dist/database/migrations
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'database', 'migrations');

/** Business-table migrations applied to every structure's schema. */
const TEMPLATE_MIGRATIONS = [
  '001_users_roles.sql',
  '002_security.sql',
  '003_system.sql',
  '004_outbox.sql',
  '005_aggregations.sql',
  '006_mp_tables.sql',
  '008_new_roles.sql',
  '009_mp_access_relax.sql',
  '010_mp_tokens.sql',
] as const;

interface MigrationRow {
  name: string;
}

function quoteIdent(schemaName: string): string {
  // schema names are internally generated as `struct_<id>`; validate strictly
  // to prevent any injection via the identifier path.
  if (!/^struct_[0-9]+$/.test(schemaName)) {
    throw new Error(`unsafe structure schema name: "${schemaName}"`);
  }
  return `"${schemaName}"`;
}

export class StructureProvisioner {
  /** Verify the template migration files actually exist on disk. */
  private async resolveTemplate(): Promise<string[]> {
    const present = new Set(
      (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')),
    );
    const missing = TEMPLATE_MIGRATIONS.filter((f) => !present.has(f));
    if (missing.length > 0) {
      throw new Error(`template migrations missing: ${missing.join(', ')}`);
    }
    return [...TEMPLATE_MIGRATIONS];
  }

  async provision(schemaName: string): Promise<void> {
    const schema = quoteIdent(schemaName);

    await postgres.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    // Per-schema migration log (separate from the global public.migrations).
    await postgres.query(
      `CREATE TABLE IF NOT EXISTS ${schema}.structure_migrations (
         id          SERIAL PRIMARY KEY,
         name        TEXT NOT NULL UNIQUE,
         applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );

    const applied = new Set(
      (await postgres.many<{ name: string }>(
        `SELECT name FROM ${schema}.structure_migrations`,
      )).map((r: MigrationRow) => r.name),
    );

    const template = await this.resolveTemplate();
    for (const file of template) {
      if (applied.has(file)) continue;
      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
      await postgres.transaction(async (client) => {
        // Scope this transaction's table creation to the structure's schema.
        // `public` is kept on the search_path so extensions (citext) and any
        // shared lookups still resolve.
        await client.query(`SET LOCAL search_path = ${schema}, public`);
        await client.query(sql);
        await client.query(
          `INSERT INTO ${schema}.structure_migrations (name) VALUES ($1)`,
          [file],
        );
      });
      log.info({ schemaName, file }, 'structure migration applied');
    }
    log.info({ schemaName, count: template.length }, 'structure schema provisioned');
  }
}

export const structureProvisioner = new StructureProvisioner();
