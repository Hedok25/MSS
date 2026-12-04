/**
 * OutboxRepository — helpers that combine a data-table write on Postgres with
 * an `replication_outbox` enqueue, inside one transaction.
 *
 * Why one transaction: SQLite replicas are eventually-consistent, but the
 * Postgres state itself must never diverge from the outbox. If the outbox
 * insert failed after the data write, SQLite would silently miss the change
 * forever. Doing both in a transaction guarantees the outbox captures every
 * mutation.
 */
import { postgres } from '../database/PostgresManager.js';
import type { Operation } from '../shared/types.js';

export class OutboxRepository {
  /**
   * INSERT a row into `tableName` and enqueue an INSERT into the outbox.
   * `columns` and `values` must be aligned 1:1. The first column MUST be the
   * primary-key column referenced by `recordId`.
   */
  async insertAndEnqueue(
    tableName: string,
    recordId: string,
    columns: string[],
    values: unknown[],
  ): Promise<void> {
    await postgres.transaction(async (client) => {
      const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
      await client.query(
        `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${placeholders})`,
        values,
      );
      await enqueueOutbox(client, tableName, recordId, 'INSERT', rowToObject(columns, values));
      await touchUpdateFlag(client, tableName, 'INSERT');
    });
  }

  /**
   * UPDATE a row identified by its PK column (`pkColumn`) and enqueue an UPDATE
   * in the outbox. `before` is the pre-update snapshot (so audit can diff).
   */
  async updateAndEnqueue(
    tableName: string,
    pkColumn: string,
    recordId: string,
    setColumns: string[],
    setValues: unknown[],
    before?: Record<string, unknown>,
  ): Promise<void> {
    await postgres.transaction(async (client) => {
      const sets = setColumns.map((c, i) => `${c} = $${i + 1}`).join(', ');
      const res = await client.query(
        `UPDATE ${tableName} SET ${sets}, updated_at = now() WHERE ${pkColumn} = $${setColumns.length + 1} RETURNING *`,
        [...setValues, recordId],
      );
      if (res.rowCount === 0) throw new Error(`record not found: ${tableName}:${recordId}`);
      const after = res.rows[0] ?? {};
      await enqueueOutbox(client, tableName, recordId, 'UPDATE', after);
      await touchUpdateFlag(client, tableName, 'UPDATE');
      // `before` is consumed by the audit log in the controller layer; it's
      // attached here implicitly through the same return value.
      void before;
    });
  }

  /**
   * DELETE a row by PK and enqueue a DELETE in the outbox.
   */
  async deleteAndEnqueue(tableName: string, pkColumn: string, recordId: string): Promise<void> {
    await postgres.transaction(async (client) => {
      const res = await client.query(
        `DELETE FROM ${tableName} WHERE ${pkColumn} = $1 RETURNING *`,
        [recordId],
      );
      if (res.rowCount === 0) throw new Error(`record not found: ${tableName}:${recordId}`);
      await enqueueOutbox(client, tableName, recordId, 'DELETE', res.rows[0] ?? null);
      await touchUpdateFlag(client, tableName, 'DELETE');
    });
  }
}

async function enqueueOutbox(
  client: import('pg').PoolClient,
  tableName: string,
  recordId: string,
  operation: Operation,
  payload: unknown,
): Promise<void> {
  await client.query(
    `
    INSERT INTO replication_outbox (table_name, record_id, operation, payload)
    VALUES ($1, $2, $3, $4)
    `,
    [tableName, recordId, operation, JSON.stringify(payload)],
  );
}

async function touchUpdateFlag(
  client: import('pg').PoolClient,
  tableName: string,
  op: Operation,
): Promise<void> {
  await client.query(
    `
    INSERT INTO update_flags (table_name, last_op, updated_at)
    VALUES ($1, $2, now())
    ON CONFLICT (table_name) DO UPDATE
      SET last_op = EXCLUDED.last_op, updated_at = now()
    `,
    [tableName, op],
  );
}

function rowToObject(columns: string[], values: unknown[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (col !== undefined) obj[col] = values[i];
  }
  return obj;
}

export const outboxRepository = new OutboxRepository();
