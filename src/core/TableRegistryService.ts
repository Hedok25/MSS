/**
 * TableRegistryService — registry of every Postgres table that should be
 *   (a) served by the CRUD controller,
 *   (b) replicated to a SQLite replica.
 *
 * Metadata comes from the `table_registry` table and is cached in memory at
 * boot. The `config` JSONB may carry:
 *   { requiredRoles?: RoleName[], marketplaceScope?: boolean, writeRoles?: RoleName[] }
 *
 * `register()` inserts/upserts a row; `resolveByMarketplace()` is used by the
 * admin panel to pick which tables belong to a given marketplace.
 */
import { postgres } from '../database/PostgresManager.js';
import { moduleLogger } from './logger/index.js';
import type { Marketplace } from '../config/index.js';
import type { RoleName } from '../shared/types.js';

const log = moduleLogger('TableRegistryService');

export interface TableConfig {
  requiredRoles?: RoleName[];
  writeRoles?: RoleName[];
  /** When true, the marketplace column filters rows by the user's shopAccess. */
  marketplaceScope?: boolean;
  /** Free-form display hints for the admin UI (columns to show, etc.). */
  display?: { columns?: string[]; title?: string };
}

export interface TableMeta {
  table_name: string;
  marketplace: Marketplace | null;
  branch: string;
  pattern: string | null;
  unique_keys: string[];
  config: TableConfig;
}

interface RegistryRow {
  table_name: string;
  marketplace: Marketplace | null;
  branch: string;
  pattern: string | null;
  unique_keys: string[];
  config: TableConfig;
}

export class TableRegistryService {
  private cache = new Map<string, TableMeta>();
  private loaded = false;

  /** Load every row from `table_registry` into memory. */
  async load(): Promise<void> {
    const rows = await postgres.many<RegistryRow>(
      'SELECT table_name, marketplace, branch, pattern, unique_keys, config FROM table_registry',
    );
    this.cache.clear();
    for (const r of rows) {
      this.cache.set(r.table_name, {
        table_name: r.table_name,
        marketplace: r.marketplace,
        branch: r.branch,
        pattern: r.pattern,
        unique_keys: r.unique_keys ?? [],
        config: normalizeConfig(r.config),
      });
    }
    this.loaded = true;
    log.info({ count: this.cache.size }, 'table registry loaded');
  }

  list(): TableMeta[] {
    return Array.from(this.cache.values());
  }

  get(tableName: string): TableMeta | undefined {
    return this.cache.get(tableName);
  }

  byMarketplace(mp: Marketplace): TableMeta[] {
    return this.list().filter((t) => t.marketplace === mp);
  }

  /** Insert/upsert a registry entry and refresh the in-memory cache. */
  async register(meta: Omit<TableMeta, 'config'> & { config?: TableConfig }): Promise<void> {
    await postgres.query(
      `
      INSERT INTO table_registry (table_name, marketplace, branch, pattern, unique_keys, config)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (table_name) DO UPDATE
        SET marketplace = EXCLUDED.marketplace,
            branch      = EXCLUDED.branch,
            pattern     = EXCLUDED.pattern,
            unique_keys = EXCLUDED.unique_keys,
            config      = EXCLUDED.config,
            updated_at  = now()
      `,
      [
        meta.table_name,
        meta.marketplace,
        meta.branch,
        meta.pattern,
        meta.unique_keys,
        JSON.stringify(meta.config ?? {}),
      ],
    );
    await this.load();
    log.info({ table: meta.table_name }, 'table registered');
  }

  ensureLoaded(): void {
    if (!this.loaded) {
      throw new Error('TableRegistryService not loaded — call load() at boot');
    }
  }
}

function normalizeConfig(raw: unknown): TableConfig {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  return {
    requiredRoles: Array.isArray(obj.requiredRoles) ? (obj.requiredRoles as RoleName[]) : undefined,
    writeRoles: Array.isArray(obj.writeRoles) ? (obj.writeRoles as RoleName[]) : undefined,
    marketplaceScope: typeof obj.marketplaceScope === 'boolean' ? obj.marketplaceScope : undefined,
    display:
      obj.display && typeof obj.display === 'object'
        ? (obj.display as TableConfig['display'])
        : undefined,
  };
}

export const tableRegistry = new TableRegistryService();
