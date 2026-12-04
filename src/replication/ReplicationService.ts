/**
 * ReplicationService — drains `replication_outbox` and applies changes to the
 * SQLite replicas.
 *
 *  - Polls every REPLICATION_POLL_INTERVAL_MS for unapplied rows (batched).
 *  - Routes each row to the right replica file via `replicaFor(table)`:
 *      seller.sqlite  ← users, roles, settings, update_flags, agg_*, table_registry
 *      mp_<mp>.sqlite ← mp_<mp>_*
 *  - Opens a *writable* better-sqlite3 handle per file (separate from the
 *    readonly handles used by the API). WAL + busy_timeout for concurrency.
 *  - `fullRefresh()` rebuilds every replica from Postgres in one shot — used
 *    at boot and by the `replication:refresh` schedule.
 *
 * Sensitive tables (users.password_hash etc.) are projected away in
 * `projectColumns()` so they never reach SQLite.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { config } from '../config/index.js';
import { postgres } from '../database/PostgresManager.js';
import { sqliteReplicas } from '../database/SqliteReplicaManager.js';
import { moduleLogger } from '../core/logger/index.js';
import type { Marketplace } from '../config/index.js';
import type { Operation, OutboxRow } from '../shared/types.js';

const log = moduleLogger('ReplicationService');

type ReplicaKey = 'seller' | Marketplace;

const SELLER_TABLES = new Set([
  'users',
  'roles',
  'settings',
  'update_flags',
  'table_registry',
  'agg_sales',
  'agg_stocks',
  'agg_finance',
]);

// Columns that must NEVER be replicated to SQLite (sensitive).
const REDACTED_COLUMNS: Record<string, string[]> = {
  users: ['password_hash'],
  refresh_tokens: ['token_hash'],
  api_keys: ['key_hash'],
  encrypted_secrets: ['encrypted_value', 'iv', 'auth_tag'],
};

export class ReplicationService {
  private writers = new Map<ReplicaKey, Database.Database>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lag = 0;

  /** Open writable handles for every replica file. */
  start(): void {
    if (this.timer) return;
    this.ensureWriters();
    this.timer = setInterval(() => void this.drain().catch((err) => {
      log.error({ err }, 'replication drain failed');
    }), config.REPLICATION_POLL_INTERVAL_MS);
    this.running = true;
    log.info({ intervalMs: config.REPLICATION_POLL_INTERVAL_MS }, 'replication started');
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
    // Drain one last time so nothing is left pending at shutdown.
    await this.drain().catch(() => undefined);
    for (const [key, db] of this.writers) {
      try {
        db.close();
      } catch (err) {
        log.warn({ err, key }, 'failed closing writer');
      }
    }
    this.writers.clear();
    log.info('replication stopped');
  }

  isRunning(): boolean {
    return this.running;
  }

  getLag(): number {
    return this.lag;
  }

  private ensureWriters(): void {
    for (const key of ['seller', 'wb', 'ozon', 'yandex'] as ReplicaKey[]) {
      if (this.writers.has(key)) continue;
      const path = sqliteReplicas.filePath(key);
      const db = new Database(path);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('busy_timeout = 5000');
      this.writers.set(key, db);
      log.info({ key, path }, 'replication writer opened');
    }
  }

  private replicaFor(table: string): Database.Database | null {
    let key: ReplicaKey;
    if (SELLER_TABLES.has(table)) {
      key = 'seller';
    } else if (table.startsWith('mp_wb_')) {
      key = 'wb';
    } else if (table.startsWith('mp_ozon_')) {
      key = 'ozon';
    } else if (table.startsWith('mp_yandex_')) {
      key = 'yandex';
    } else {
      // Unknown table — replicate into seller.sqlite by default.
      key = 'seller';
    }
    return this.writers.get(key) ?? null;
  }

  /** Pull and apply one batch from the outbox. */
  async drain(): Promise<number> {
    const batch = await postgres.many<OutboxRow>(
      `
      SELECT id, table_name, record_id, operation, payload, created_at
      FROM replication_outbox
      WHERE applied_at IS NULL
      ORDER BY id
      LIMIT $1
      FOR UPDATE SKIP LOCKED
      `,
      [config.REPLICATION_BATCH_SIZE],
    );
    if (batch.length === 0) {
      this.lag = 0;
      return 0;
    }

    const appliedIds: string[] = [];
    for (const row of batch) {
      try {
        this.applyRow(row);
        appliedIds.push(row.id);
      } catch (err) {
        log.error({ err, row }, 'failed applying outbox row — will retry next drain');
        // Don't mark as applied; the row stays pending and we'll try again.
        // To avoid a hot loop on a permanently-broken row, the scheduler also
        // runs `releaseStuckTasks`-style cleanup; for now we simply break.
        break;
      }
    }

    if (appliedIds.length > 0) {
      await postgres.query(
        `UPDATE replication_outbox SET applied_at = now() WHERE id = ANY($1::bigint[])`,
        [appliedIds],
      );
    }

    this.lag = batch.length - appliedIds.length;
    log.debug({ applied: appliedIds.length, total: batch.length }, 'drain complete');
    return appliedIds.length;
  }

  private applyRow(row: OutboxRow): void {
    const db = this.replicaFor(row.table_name);
    if (!db) return;
    ensureTableSchema(db, row.table_name);

    const payload = (row.payload ?? null) as Record<string, unknown> | null;
    const op = row.operation as Operation;

    if (op === 'DELETE') {
      db.prepare(`DELETE FROM ${row.table_name} WHERE id = ?`).run(row.record_id);
      return;
    }
    if (!payload) return;

    const safe = stripRedacted(row.table_name, payload);
    if (op === 'INSERT') {
      upsertRow(db, row.table_name, safe);
    } else if (op === 'UPDATE') {
      upsertRow(db, row.table_name, safe);
    }
  }

  /**
   * Rebuild every replica from Postgres in one shot. Used at boot and via the
   * `replication:refresh` schedule. Destructive — drops & recreates tables.
   */
  async fullRefresh(): Promise<void> {
    log.info('starting full refresh');
    this.ensureWriters();

    // 1) Seller replica
    const sellerDb = this.writers.get('seller')!;
    await refreshTable(sellerDb, postgres, 'roles', ['id', 'name', 'permissions', 'created_at']);
    await refreshTable(sellerDb, postgres, 'users', ['id', 'email', 'role_id', 'is_active', 'created_at', 'updated_at']);
    await refreshTable(sellerDb, postgres, 'settings', ['key', 'value', 'updated_at']);
    await refreshTable(sellerDb, postgres, 'update_flags', ['table_name', 'updated_at', 'last_op']);
    await refreshTable(sellerDb, postgres, 'table_registry', ['id', 'table_name', 'marketplace', 'branch', 'pattern', 'unique_keys', 'config', 'created_at', 'updated_at']);
    await refreshTable(sellerDb, postgres, 'agg_sales', ['id', 'marketplace', 'date_key', 'granularity', 'orders', 'revenue', 'units', 'avg_check', 'created_at']);
    await refreshTable(sellerDb, postgres, 'agg_stocks', ['id', 'marketplace', 'date_key', 'warehouse', 'sku', 'quantity', 'in_transit', 'created_at']);
    await refreshTable(sellerDb, postgres, 'agg_finance', ['id', 'marketplace', 'date_key', 'revenue', 'commission', 'logistics', 'returns', 'net_profit', 'margin', 'created_at']);

    // 2) MP replicas — dynamically discover mp_* tables.
    const mpTables = await postgres.many<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name LIKE 'mp_%' ORDER BY table_name
    `);
    for (const { table_name } of mpTables) {
      const db = this.replicaFor(table_name);
      if (!db) continue;
      await refreshTable(db, postgres, table_name);
    }

    // 3) Mark every pending outbox row as applied — fullRefresh is a snapshot.
    await postgres.query('UPDATE replication_outbox SET applied_at = now() WHERE applied_at IS NULL');
    log.info('full refresh complete');
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stripRedacted(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const redacted = REDACTED_COLUMNS[table];
  if (!redacted) return row;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!redacted.includes(k)) out[k] = v;
  }
  return out;
}

function ensureTableSchema(db: Database.Database, table: string): void {
  // SQLite tables are created lazily with an `id` PK + JSONB-as-text body.
  // The fullRefresh path also recreates them; this is the streaming path.
  db.prepare(
    `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, body TEXT)`,
  ).run();
}

function upsertRow(db: Database.Database, table: string, row: Record<string, unknown>): void {
  // We store every replicated row as a JSON blob keyed by id; this keeps the
  // schema flexible even when Postgres adds columns. The CRUD controller uses
  // json_extract() to filter/sort on known columns.
  const id = String(row.id ?? '');
  if (!id) return;
  const json = JSON.stringify(row);
  db.prepare(
    `INSERT INTO ${table} (id, body) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
  ).run(id, json);
}

async function refreshTable(
  db: Database.Database,
  pg: typeof postgres,
  table: string,
  columns?: string[],
): Promise<void> {
  // Discover columns if not provided.
  const cols =
    columns ??
    (await pg.many<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
      [table],
    )).map((r) => r.column_name);

  if (cols.length === 0) return;

  // Drop & recreate as a JSON-body table to match the streaming path.
  db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  db.prepare(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, body TEXT)`).run();

  const insert = db.prepare(
    `INSERT INTO ${table} (id, body) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
  );

  // Stream rows in batches to avoid loading everything into memory.
  const BATCH = 1000;
  let offset = 0;
  // Pick the id column (prefer "id", else first column).
  const idCol = cols.includes('id') ? 'id' : cols[0]!;
  for (;;) {
    const rows = await pg.many<Record<string, unknown>>(
      `SELECT ${cols.join(', ')} FROM ${table} ORDER BY ${idCol} LIMIT $1 OFFSET $2`,
      [BATCH, offset],
    );
    if (rows.length === 0) break;
    const tx = db.transaction((batch: Record<string, unknown>[]) => {
      for (const r of batch) {
        const id = String(r[idCol] ?? '');
        if (!id) continue;
        insert.run(id, JSON.stringify(stripRedacted(table, r)));
      }
    });
    tx(rows);
    offset += rows.length;
    if (rows.length < BATCH) break;
  }
  log.debug({ table, count: offset }, 'refreshed table');
}

export const replicationService = new ReplicationService();
