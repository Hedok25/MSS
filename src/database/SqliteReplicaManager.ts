/**
 * SqliteReplicaManager — opens four read-only SQLite files for ONE structure.
 *
 * Variant 2: each structure owns a PRIVATE set of replicas rooted at
 * `<SQLITE_DIR>/<structureId>/`, so a structure's SQLite contains ONLY that
 * structure's tables. The default structure (single-structure deployments)
 * uses `<SQLITE_DIR>/` directly via the `sqliteReplicas` singleton — fully
 * backward compatible with the pre-Variant-2 behaviour.
 *
 * Additional structures are obtained from `sqliteReplicaRegistry.forStructure(id)`
 * (a cached factory). The REST API never writes to SQLite; writes go through
 * the ReplicationService's separate writable handles.
 *
 *  - seller.sqlite:    users (without hashes), roles, settings, update_flags,
 *                      agg_*, table_registry
 *  - mp_wb.sqlite:     mp_wb_*
 *  - mp_ozon.sqlite:   mp_ozon_*
 *  - mp_yandex.sqlite: mp_yandex_*
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { config } from '../config/index.js';
import { moduleLogger } from '../core/logger/index.js';
import type { Marketplace } from '../config/index.js';

const log = moduleLogger('SqliteReplicaManager');

export type ReplicaKey = 'seller' | Marketplace;

const FILE_NAMES: Record<ReplicaKey, string> = {
  seller: 'seller.sqlite',
  wb: 'mp_wb.sqlite',
  ozon: 'mp_ozon.sqlite',
  yandex: 'mp_yandex.sqlite',
};

/** better-sqlite3 Database type, re-exported so callers avoid the package import. */
export type SqliteDb = Database.Database;

export class SqliteReplicaManager {
  private readonly handles = new Map<ReplicaKey, SqliteDb>();

  constructor(private readonly baseDir: string) {}

  /** Base directory this manager's replica files live in. */
  get dir(): string {
    return this.baseDir;
  }

  /**
   * Open (or re-open) all replicas as read-only. Used at boot, and may be
   * called again after a full refresh.
   */
  openAll(): void {
    if (!existsSync(this.baseDir)) {
      try {
        mkdirSync(this.baseDir, { recursive: true });
        log.info({ dir: this.baseDir }, 'sqlite dir created');
      } catch (err) {
        // Wrap so the startup handler maps it to a clear code/hint and the
        // process enters degraded mode instead of crashing.
        throw new Error(`cannot create sqlite dir "${this.baseDir}": ${(err as Error).message}`);
      }
    }
    for (const [key, file] of Object.entries(FILE_NAMES) as [ReplicaKey, string][]) {
      this.openOne(key, file);
    }
  }

  private openOne(key: ReplicaKey, file: string): void {
    const existing = this.handles.get(key);
    if (existing) {
      try {
        existing.close();
      } catch (err) {
        log.warn({ err, key }, 'failed closing existing sqlite handle');
      }
    }
    const path = join(this.baseDir, file);
    // First boot: the replica file doesn't exist yet. A read-only open CANNOT
    // create a file (it raises SQLITE_CANTOPEN), so we skip it here — the
    // ReplicationService creates the file via a writable connection during
    // fullRefresh, and the read-only handle is opened lazily by get() once the
    // file appears.
    if (!existsSync(path)) {
      log.info({ key, path }, 'sqlite replica not present yet — will be created by replication');
      this.handles.delete(key);
      return;
    }
    const db = new Database(path, {
      readonly: true,
      fileMustExist: true,
    });
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    this.handles.set(key, db);
    log.info({ key, path }, 'sqlite replica opened (readonly)');
  }

  /** Get the read-only handle for a replica. */
  get(key: ReplicaKey): SqliteDb {
    let db = this.handles.get(key);
    if (!db) {
      // Lazily open if missing (e.g. file was created after boot by a refresh).
      this.openOne(key, FILE_NAMES[key]);
      db = this.handles.get(key);
    }
    if (!db) {
      throw new Error(
        `sqlite replica "${key}" is not available — file not created yet or open failed ` +
          `(check dir="${this.baseDir}" and that replication has run)`,
      );
    }
    return db;
  }

  /** Path to a replica file — used by the ReplicationService to open writeable handles. */
  filePath(key: ReplicaKey): string {
    return join(this.baseDir, FILE_NAMES[key]);
  }

  async closeAll(): Promise<void> {
    for (const [key, db] of this.handles) {
      try {
        db.close();
        log.info({ key }, 'sqlite replica closed');
      } catch (err) {
        log.warn({ err, key }, 'error closing sqlite replica');
      }
    }
    this.handles.clear();
  }
}

/**
 * Default structure's replicas (single-structure / backward compatibility).
 * Rooted at SQLITE_DIR — identical to the pre-Variant-2 behaviour. Existing
 * callers (ReplicationService, routes) keep using this singleton unchanged.
 */
export const sqliteReplicas = new SqliteReplicaManager(config.SQLITE_DIR);

/**
 * Per-structure replica registry (Variant 2). Returns a SqliteReplicaManager
 * rooted at `<SQLITE_DIR>/<structureId>/`, cached per structure id. Each
 * structure's replicas are fully isolated — only that structure's tables are
 * replicated into its files. The structure id is validated to be a safe path
 * segment (alphanumeric / dash / underscore) so it cannot escape SQLITE_DIR.
 */
class SqliteReplicaRegistry {
  private readonly cache = new Map<string, SqliteReplicaManager>();

  forStructure(structureId: string | number): SqliteReplicaManager {
    const id = String(structureId);
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error(`invalid structure id (must be [A-Za-z0-9_-]): ${id}`);
    }
    let m = this.cache.get(id);
    if (!m) {
      m = new SqliteReplicaManager(join(config.SQLITE_DIR, id));
      this.cache.set(id, m);
    }
    return m;
  }

  /** True if a manager for this structure has been created. */
  has(structureId: string | number): boolean {
    return this.cache.has(String(structureId));
  }

  /** Drop a single structure's manager from the cache (closes its handles). */
  async drop(structureId: string | number): Promise<void> {
    const m = this.cache.get(String(structureId));
    if (!m) return;
    await m.closeAll();
    this.cache.delete(String(structureId));
  }

  async closeAll(): Promise<void> {
    for (const m of this.cache.values()) await m.closeAll();
    this.cache.clear();
  }
}

export const sqliteReplicaRegistry = new SqliteReplicaRegistry();
