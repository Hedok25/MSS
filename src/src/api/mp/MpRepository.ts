/**
 * MpRepository — persists raw marketplace records into the matching `mp_<mp>_*`
 * Postgres table and enqueues an outbox row.
 *
 *  - `tableName` is resolved from the registry by `(marketplace, branch)`.
 *  - Upsert semantics: each record has a stable id from the marketplace; the
 *    same record updated on the marketplace side replaces the local row.
 *
 * This is the "save" half of every adapter. The "fetch" half lives in the
 * adapter itself, which calls `httpClient` then `repo.upsertMany`.
 */
import { postgres } from '../../database/PostgresManager.js';
import { tableRegistry } from '../../core/TableRegistryService.js';
import { moduleLogger } from '../../core/logger/index.js';
import type { Marketplace } from '../../config/index.js';

const log = moduleLogger('MpRepository');

export interface MpUpsertRow {
  id: string;
  date_key?: string | Date;
  sku?: string;
  body: Record<string, unknown>;
}

export class MpRepository {
  /** Upsert many rows for one table in a single transaction. */
  async upsertMany(
    marketplace: Marketplace,
    branch: string,
    rows: MpUpsertRow[],
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const meta = tableRegistry
      .byMarketplace(marketplace)
      .find((m) => m.branch === branch);
    if (!meta) throw new Error(`no registered table for ${marketplace}/${branch}`);
    const table = meta.table_name;

    let applied = 0;
    await postgres.transaction(async (client) => {
      for (const row of rows) {
        const dateKey = row.date_key instanceof Date
          ? row.date_key.toISOString().slice(0, 10)
          : (row.date_key ?? '1970-01-01');
        const res = await client.query(
          `
          INSERT INTO ${table} (id, date_key, sku, body, updated_at)
          VALUES ($1, $2, $3, $4, now())
          ON CONFLICT (id) DO UPDATE
            SET date_key = EXCLUDED.date_key,
                sku      = EXCLUDED.sku,
                body     = EXCLUDED.body,
                updated_at = now()
          RETURNING (xmax = 0) AS inserted
          `,
          [row.id, dateKey, row.sku ?? null, JSON.stringify(row.body)],
        );
        const inserted = (res.rows[0] as { inserted?: boolean } | undefined)?.inserted;
        const op = inserted ? 'INSERT' : 'UPDATE';
        await client.query(
          `
          INSERT INTO replication_outbox (table_name, record_id, operation, payload)
          VALUES ($1, $2, $3, $4)
          `,
          [table, row.id, op, JSON.stringify({ id: row.id, date_key: dateKey, sku: row.sku, body: row.body })],
        );
        applied++;
      }
      await client.query(
        `
        INSERT INTO update_flags (table_name, last_op, updated_at)
        VALUES ($1, 'UPDATE', now())
        ON CONFLICT (table_name) DO UPDATE
          SET last_op = EXCLUDED.last_op, updated_at = now()
        `,
        [table],
      );
    });
    log.info({ marketplace, branch, table, applied }, 'upserted MP rows');
    return applied;
  }
}

export const mpRepository = new MpRepository();
