/**
 * StructureService — registry CRUD for Variant 2 (schema-per-structure).
 *
 * Each structure maps to:
 *   - a private PG schema (`public` for the default structure, `struct_<id>`
 *     for additional ones), provisioned by `StructureProvisioner`;
 *   - a private set of SQLite replicas rooted at `<SQLITE_DIR>/<id>/`,
 *     managed by `sqliteReplicaRegistry`.
 *
 * The default structure (slug='default', schema_name='public') is created on
 * first boot so existing single-structure deployments keep working unchanged.
 *
 * NOTE (PG-side): these methods use the live Postgres pool and are exercised
 * only when PG is reachable. They compile and are logically sound, but the full
 * end-to-end flow (create structure -> provision schema -> open replicas ->
 * replicate) requires a running PG instance to integration-test.
 */
import { postgres } from '../../database/PostgresManager.js';
import { structureProvisioner } from './StructureProvisioner.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('StructureService');

export interface Structure {
  id: string;
  name: string;
  slug: string;
  schemaName: string;
  config: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
}

interface StructureRow {
  id: string;
  name: string;
  slug: string;
  schema_name: string;
  config: Record<string, unknown>;
  is_active: boolean;
  created_at: string;
}

function mapRow(r: StructureRow): Structure {
  return {
    id: String(r.id),
    name: r.name,
    slug: r.slug,
    schemaName: r.schema_name,
    config: r.config ?? {},
    isActive: r.is_active,
    createdAt: r.created_at,
  };
}

/** Validate a slug the same way at the application boundary. */
function validateSlug(slug: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
    throw new Error(`invalid slug "${slug}" (lowercase alnum + dash, 1-63 chars)`);
  }
  return slug;
}

export class StructureService {
  async list(): Promise<Structure[]> {
    const rows = await postgres.many<StructureRow>(
      `SELECT id, name, slug, schema_name, config, is_active, created_at
       FROM structures ORDER BY id`,
    );
    return rows.map(mapRow);
  }

  async get(id: string | number): Promise<Structure | null> {
    const r = await postgres.one<StructureRow>(
      `SELECT id, name, slug, schema_name, config, is_active, created_at
       FROM structures WHERE id = $1`,
      [String(id)],
    );
    return r ? mapRow(r) : null;
  }

  async getBySlug(slug: string): Promise<Structure | null> {
    const r = await postgres.one<StructureRow>(
      `SELECT id, name, slug, schema_name, config, is_active, created_at
       FROM structures WHERE slug = $1`,
      [slug],
    );
    return r ? mapRow(r) : null;
  }

  /** The default structure (slug='default'); created on first boot. */
  async getDefault(): Promise<Structure> {
    const r = await postgres.one<StructureRow>(
      `SELECT id, name, slug, schema_name, config, is_active, created_at
       FROM structures WHERE slug = 'default'`,
    );
    if (!r) throw new Error('default structure not found — run bootstrapStructures');
    return mapRow(r);
  }

  /**
   * Create a new structure: insert the registry row (schema_name = struct_<id>),
   * then provision its private PG schema from the template migrations. The
   * SQLite replicas are NOT opened here — they are created lazily by the
   * ReplicationService when it first drains the structure's outbox, and opened
   * read-only by `sqliteReplicaRegistry.forStructure(id)` on demand.
   */
  async create(
    name: string,
    slug: string,
    cfg: Record<string, unknown> = {},
  ): Promise<Structure> {
    validateSlug(slug);
    if (!name || name.length > 120) throw new Error('name required (≤120 chars)');

    // Insert with a placeholder schema_name, then set it from the assigned id.
    const r = await postgres.one<StructureRow>(
      `INSERT INTO structures (name, slug, schema_name, config)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING id, name, slug, schema_name, config, is_active, created_at`,
      [name, slug, '__pending__', JSON.stringify(cfg)],
    );
    if (!r) throw new Error('structure insert returned no row');
    const id = String(r.id);
    const schemaName = `struct_${id}`;
    await postgres.query(
      `UPDATE structures SET schema_name = $1, updated_at = now() WHERE id = $2`,
      [schemaName, id],
    );

    log.info({ id, slug, schemaName }, 'provisioning structure schema');
    await structureProvisioner.provision(schemaName);

    const created = await this.get(id);
    if (!created) throw new Error(`structure ${id} vanished after create`);
    log.info({ id, slug, schemaName }, 'structure created');
    return created;
  }

  async setActive(id: string | number, active: boolean): Promise<void> {
    await postgres.query(
      `UPDATE structures SET is_active = $1, updated_at = now() WHERE id = $2`,
      [active, String(id)],
    );
  }
}

export const structureService = new StructureService();
