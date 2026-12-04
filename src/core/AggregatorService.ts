/**
 * AggregatorService — turns raw MP rows into daily/weekly/monthly KPIs.
 *
 *  - Reads from Postgres (the source of truth, never from SQLite replicas).
 *  - Writes results into `agg_sales`, `agg_stocks`, `agg_finance` via UPSERT,
 *    and each write enqueues an outbox row so the SQLite replicas pick up the
 *    new aggregates for fast dashboard reads.
 *  - After a successful run, optionally triggers a `GOOGLE_SYNC` job so the
 *    spreadsheet reflects the latest figures.
 *
 * The aggregation SQL is intentionally simple — it groups by date and pulls
 * the relevant fields out of the JSONB `body` column. Real deployments will
 * want to refine the JSON path expressions per marketplace (see the per-MP
 * extractors below).
 */
import { postgres } from '../database/PostgresManager.js';
import { queueService } from './queue/QueueService.js';
import { moduleLogger } from './logger/index.js';
import { MARKETPLACES, type Marketplace } from '../config/index.js';

const log = moduleLogger('AggregatorService');

export class AggregatorService {
  /** Rebuild `agg_sales` for the last N days. */
  async aggregateSales(days = 30): Promise<number> {
    let total = 0;
    for (const mp of MARKETPLACES) {
      const rows = await postgres.many<{
        date_key: string;
        orders: string;
        revenue: string;
        units: string;
      }>(
        `
        SELECT (body->>'date_key')::date AS date_key,
               count(*)::text                       AS orders,
               COALESCE(SUM((body->>'totalPrice')::numeric), 0)::text AS revenue,
               count(*)::text                       AS units
          FROM mp_${mp}_orders
         WHERE body->>'date_key' IS NOT NULL
           AND (body->>'date_key')::date >= now()::date - ($1 || ' days')::interval::date
         GROUP BY (body->>'date_key')::date
        `,
        [String(days)],
      );
      await upsertAggSales(mp, rows);
      total += rows.length;
    }
    log.info({ days, rows: total }, 'agg_sales rebuilt');
    await this.maybeTriggerGoogleSync();
    return total;
  }

  /** Rebuild `agg_stocks` for today. */
  async aggregateStocks(): Promise<number> {
    const today = new Date().toISOString().slice(0, 10);
    let total = 0;
    for (const mp of MARKETPLACES) {
      const rows = await postgres.many<{
        sku: string;
        warehouse: string;
        quantity: string;
        in_transit: string;
      }>(
        `
        SELECT COALESCE(body->>'sku', sku) AS sku,
               COALESCE(body->>'warehouse', 'default') AS warehouse,
               COALESCE((body->>'amount')::bigint, (body->>'present')::bigint, 0)::text AS quantity,
               COALESCE((body->>'in_transit')::bigint, (body->>'coming')::bigint, 0)::text AS in_transit
          FROM mp_${mp}_stocks
         WHERE date_key = $1::date
        `,
        [today],
      );
      await upsertAggStocks(mp, today, rows);
      total += rows.length;
    }
    log.info({ today, rows: total }, 'agg_stocks rebuilt');
    await this.maybeTriggerGoogleSync();
    return total;
  }

  /**
   * Rebuild `agg_finance`. The body fields vary per marketplace; we sum the
   * well-known numeric fields and compute net_profit and margin.
   */
  async aggregateFinance(days = 30): Promise<number> {
    let total = 0;
    for (const mp of MARKETPLACES) {
      const rows = await postgres.many<{
        date_key: string;
        revenue: string;
        commission: string;
        logistics: string;
        returns: string;
      }>(
        `
        SELECT (body->>'date_key')::date AS date_key,
               COALESCE(SUM((body->>'revenue')::numeric), 0)::text      AS revenue,
               COALESCE(SUM((body->>'commission')::numeric), 0)::text   AS commission,
               COALESCE(SUM((body->>'logistics')::numeric), 0)::text    AS logistics,
               COALESCE(SUM((body->>'returns')::numeric), 0)::text      AS returns
          FROM mp_${mp}_orders
         WHERE body->>'date_key' IS NOT NULL
           AND (body->>'date_key')::date >= now()::date - ($1 || ' days')::interval::date
         GROUP BY (body->>'date_key')::date
        `,
        [String(days)],
      );
      await upsertAggFinance(mp, rows);
      total += rows.length;
    }
    log.info({ days, rows: total }, 'agg_finance rebuilt');
    await this.maybeTriggerGoogleSync();
    return total;
  }

  /** If Google sync is configured, enqueue a sync job so the sheet refreshes. */
  private async maybeTriggerGoogleSync(): Promise<void> {
    const { config } = await import('../config/index.js');
    if (config.GOOGLE_SPREADSHEET_ID) {
      await queueService.enqueue('google:sync', {}).catch(() => undefined);
    }
  }
}

async function upsertAggSales(
  mp: Marketplace,
  rows: Array<{ date_key: string; orders: string; revenue: string; units: string }>,
): Promise<void> {
  if (rows.length === 0) return;
  await postgres.transaction(async (client) => {
    for (const r of rows) {
      const orders = Number(r.orders);
      const units = Number(r.units);
      const revenue = Number(r.revenue);
      const avg = orders > 0 ? revenue / orders : 0;
      const res = await client.query(
        `
        INSERT INTO agg_sales (marketplace, date_key, granularity, orders, revenue, units, avg_check)
        VALUES ($1, $2, 'day', $3, $4, $5, $6)
        ON CONFLICT (marketplace, date_key, granularity) DO UPDATE
          SET orders = EXCLUDED.orders, revenue = EXCLUDED.revenue, units = EXCLUDED.units,
              avg_check = EXCLUDED.avg_check, created_at = now()
        RETURNING id
        `,
        [mp, r.date_key, orders, revenue, units, avg],
      );
      await enqueueAgg(client, 'agg_sales', res.rows[0]?.id);
    }
  });
}

async function upsertAggStocks(
  mp: Marketplace,
  dateKey: string,
  rows: Array<{ sku: string; warehouse: string; quantity: string; in_transit: string }>,
): Promise<void> {
  if (rows.length === 0) return;
  await postgres.transaction(async (client) => {
    for (const r of rows) {
      const res = await client.query(
        `
        INSERT INTO agg_stocks (marketplace, date_key, warehouse, sku, quantity, in_transit)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (marketplace, date_key, sku, warehouse) DO UPDATE
          SET quantity = EXCLUDED.quantity, in_transit = EXCLUDED.in_transit, created_at = now()
        RETURNING id
        `,
        [mp, dateKey, r.warehouse, r.sku, Number(r.quantity), Number(r.in_transit)],
      );
      await enqueueAgg(client, 'agg_stocks', res.rows[0]?.id);
    }
  });
}

async function upsertAggFinance(
  mp: Marketplace,
  rows: Array<{
    date_key: string;
    revenue: string;
    commission: string;
    logistics: string;
    returns: string;
  }>,
): Promise<void> {
  if (rows.length === 0) return;
  await postgres.transaction(async (client) => {
    for (const r of rows) {
      const revenue = Number(r.revenue);
      const commission = Number(r.commission);
      const logistics = Number(r.logistics);
      const returns = Number(r.returns);
      const net = revenue - commission - logistics - returns;
      const margin = revenue > 0 ? (net / revenue) * 100 : 0;
      const res = await client.query(
        `
        INSERT INTO agg_finance (marketplace, date_key, revenue, commission, logistics, returns, net_profit, margin)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (marketplace, date_key) DO UPDATE
          SET revenue = EXCLUDED.revenue, commission = EXCLUDED.commission, logistics = EXCLUDED.logistics,
              returns = EXCLUDED.returns, net_profit = EXCLUDED.net_profit, margin = EXCLUDED.margin,
              created_at = now()
        RETURNING id
        `,
        [mp, r.date_key, revenue, commission, logistics, returns, net, margin],
      );
      await enqueueAgg(client, 'agg_finance', res.rows[0]?.id);
    }
  });
}

async function enqueueAgg(
  client: import('pg').PoolClient,
  table: string,
  id: unknown,
): Promise<void> {
  if (!id) return;
  await client.query(
    `
    INSERT INTO replication_outbox (table_name, record_id, operation, payload)
    SELECT $1, $2::text, 'UPDATE', row_to_json(t) FROM ${table} t WHERE t.id = $2::bigint
    `,
    [table, String(id)],
  );
}

export const aggregatorService = new AggregatorService();
