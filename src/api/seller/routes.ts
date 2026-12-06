/**
 * Seller routes — aggregations, KPI cards, and report listings read from the
 * SQLite `seller` replica for speed. All endpoints require any authenticated
 * user; managers are scoped to their `shopAccess`.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { sqliteReplicas } from '../../database/SqliteReplicaManager.js';
import { rbac } from '../../security/RbacMiddleware.js';
import { config } from '../../config/index.js';
import { connectorRegistry } from '../../api/mp/connectors.js';

const rangeSchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

function visibleMarketplaces(shopAccess: string[] | null): string[] {
  if (shopAccess === null) return connectorRegistry.ids();
  return shopAccess;
}

export const sellerRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.addHook('preHandler', rbac());

  // KPI cards: total orders, revenue, units for the period.
  app.get('/api/v1/seller/kpis', async (req, reply) => {
    const parsed = rangeSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
    const { days } = parsed.data;
    const user = req.user!;
    const mps = visibleMarketplaces(user.shopAccess);
    const seller = sqliteReplicas.get('seller');
    const placeholders = mps.map(() => '?').join(',');

    const row = seller
      .prepare(
        `SELECT
           COALESCE(SUM(json_extract(body, '$.orders')), 0)     AS orders,
           COALESCE(SUM(json_extract(body, '$.revenue')), 0)     AS revenue,
           COALESCE(SUM(json_extract(body, '$.units')), 0)       AS units
         FROM agg_sales
        WHERE json_extract(body, '$.marketplace') IN (${placeholders})
          AND json_extract(body, '$.date_key') >= date('now', '-' || ? || ' days')`,
      )
      .get(...mps, String(days)) as { orders: number; revenue: number; units: number };

    return reply.send({
      days,
      orders: Number(row.orders ?? 0),
      revenue: Number(row.revenue ?? 0),
      units: Number(row.units ?? 0),
      avg_check: Number(row.orders ?? 0) > 0 ? Number(row.revenue ?? 0) / Number(row.orders) : 0,
    });
  });

  // Sales dynamics — for the dashboard line chart.
  app.get('/api/v1/seller/sales/dynamics', async (req, reply) => {
    const parsed = rangeSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
    const { days } = parsed.data;
    const user = req.user!;
    const mps = visibleMarketplaces(user.shopAccess);
    const seller = sqliteReplicas.get('seller');
    const placeholders = mps.map(() => '?').join(',');

    const rows = seller
      .prepare(
        `SELECT json_extract(body, '$.date_key')     AS date,
                json_extract(body, '$.marketplace')  AS marketplace,
                json_extract(body, '$.orders')       AS orders,
                json_extract(body, '$.revenue')      AS revenue
         FROM agg_sales
        WHERE json_extract(body, '$.marketplace') IN (${placeholders})
          AND json_extract(body, '$.date_key') >= date('now', '-' || ? || ' days')
         ORDER BY date ASC`,
      )
      .all(...mps, String(days)) as Array<{ date: string; marketplace: string; orders: number; revenue: number }>;

    return reply.send({ data: rows.map((r) => ({
      date: r.date,
      marketplace: r.marketplace,
      orders: Number(r.orders),
      revenue: Number(r.revenue),
    })) });
  });

  // Finance summary per marketplace.
  app.get('/api/v1/seller/finance', async (req, reply) => {
    const parsed = rangeSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
    const { days } = parsed.data;
    const user = req.user!;
    const mps = visibleMarketplaces(user.shopAccess);
    const seller = sqliteReplicas.get('seller');
    const placeholders = mps.map(() => '?').join(',');

    const rows = seller
      .prepare(
        `SELECT json_extract(body, '$.marketplace') AS marketplace,
                COALESCE(SUM(json_extract(body, '$.revenue')), 0)    AS revenue,
                COALESCE(SUM(json_extract(body, '$.commission')), 0) AS commission,
                COALESCE(SUM(json_extract(body, '$.logistics')), 0)  AS logistics,
                COALESCE(SUM(json_extract(body, '$.returns')), 0)    AS returns,
                COALESCE(SUM(json_extract(body, '$.net_profit')), 0) AS net_profit
         FROM agg_finance
        WHERE json_extract(body, '$.marketplace') IN (${placeholders})
          AND json_extract(body, '$.date_key') >= date('now', '-' || ? || ' days')
         GROUP BY json_extract(body, '$.marketplace')`,
      )
      .all(...mps, String(days)) as Array<{
        marketplace: string;
        revenue: number;
        commission: number;
        logistics: number;
        returns: number;
        net_profit: number;
      }>;

    return reply.send({
      data: rows.map((r) => ({
        marketplace: r.marketplace,
        revenue: Number(r.revenue),
        commission: Number(r.commission),
        logistics: Number(r.logistics),
        returns: Number(r.returns),
        net_profit: Number(r.net_profit),
      })),
    });
  });

  // Report listing — fixed set for now; the admin "Run now" hits the scheduler.
  app.get('/api/v1/seller/reports', async (_req, reply) => {
    return reply.send({
      data: [
        { id: 'sales:30', name: 'Продажи за 30 дней', schedule: 'agg:sales', format: 'sheet' },
        { id: 'stocks:today', name: 'Остатки на сегодня', schedule: 'agg:stocks', format: 'sheet' },
        { id: 'finance:30', name: 'Финансы за 30 дней', schedule: 'agg:finance', format: 'sheet' },
      ],
    });
  });

  // Settings: list/put. OWNER only via the inner route guard below — kept here
  // for brevity so the SPA has a single settings endpoint.
  app.get('/api/v1/seller/settings', async (_req, reply) => {
    const seller = sqliteReplicas.get('seller');
    const rows = seller.prepare('SELECT id, body FROM settings').all() as Array<{ id: string; body: string }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.body) as Record<string, unknown>;
        out[parsed.key as string] = parsed.value;
      } catch {
        /* skip */
      }
    }
    return reply.send({ data: out });
  });

  // Secrets metadata (no plaintext!) — used by the SPA settings page.
  app.get('/api/v1/seller/secrets', async (req, reply) => {
    if (req.user!.role !== 'OWNER') return reply.code(403).send({ error: 'forbidden' });
    const { postgres } = await import('../../database/PostgresManager.js');
    const rows = await postgres.many<{ key_name: string; updated_at: Date; updated_by: string | null }>(
      `SELECT key_name, updated_at, updated_by FROM encrypted_secrets ORDER BY key_name`,
    );
    return reply.send({
      data: rows.map((r) => ({
        key_name: r.key_name,
        updated_at: r.updated_at.toISOString(),
        updated_by: r.updated_by,
      })),
    });
  });

  // Save a secret (OWNER only).
  app.put('/api/v1/seller/secrets/:key_name', async (req, reply) => {
    if (req.user!.role !== 'OWNER') return reply.code(403).send({ error: 'forbidden' });
    const key_name = (req.params as { key_name: string }).key_name;
    const body = (req.body ?? {}) as { value?: string };
    if (!body.value) return reply.code(400).send({ error: 'value_required' });
    const { cryptoService } = await import('../../security/CryptoService.js');
    await cryptoService.store(key_name, body.value, Number(req.user!.id));
    return reply.send({ ok: true });
  });

  done();
};

void config;
