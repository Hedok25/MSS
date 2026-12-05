/**
 * SqliteReplicaManager — opens four read-only SQLite files.
 *
 *  - seller.sqlite:   users (without hashes), roles, settings, update_flags,
 *                     agg_*, table_registry
 *  - mp_wb.sqlite:    mp_wb_*
 *  - mp_ozon.sqlite:  mp_ozon_*
 *  - mp_yandex.sqlite: mp_yandex_*
 *
 * All files are opened with `readonly: true`; writes go through the
 * ReplicationService, which opens a *separate* writable connection (still in
 * this process) — the REST API never writes to SQLite.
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

/**
 * better-sqlite3 Database type is exported as `Database.Database`.
 * We re-export it so callers don't have to import the package directly.
 */
export type SqliteDb = Database.Database;

export class SqliteReplicaManager {
  private readonly handles = new Map<ReplicaKey, SqliteDb>();

  // Directory creation is deferred to openAll() so a bad SQLITE_DIR or a
  // read-only filesystem surfaces as a catchable startup error (and the process
  // enters degraded mode) instead of crashing at module-import time.

  /**
   * Open (or re-open) all replicas as read-only. Used at boot, and may be
   * called again after a full refresh.
   */
  openAll(): void {
    const dir = config.SQLITE_DIR;
    if (!existsSync(dir)) {
      try {
        mkdirSync(dir, { recursive: true });
        log.info({ dir }, 'sqlite dir created');
      } catch (err) {
        // Wrap so the startup handler maps it to a clear code/hint and the
        // process enters degraded mode instead of crashing.
        throw new Error(`cannot create SQLITE_DIR "${dir}": ${(err as Error).message}`);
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
    const path = join(config.SQLITE_DIR, file);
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
          `(check SQLITE_DIR="${config.SQLITE_DIR}" and that replication has run)`,
      );
    }
    return db;
  }

  /** Path to a replica file — used by the ReplicationService to open writeable handles. */
  filePath(key: ReplicaKey): string {
    return join(config.SQLITE_DIR, FILE_NAMES[key]);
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

export const sqliteReplicas = new SqliteReplicaManager();
