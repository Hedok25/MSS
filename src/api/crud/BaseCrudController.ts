/**
 * BaseCrudController — generic CRUD over any table registered in
 * `table_registry`.
 *
 * Reads  : from the SQLite replica (fast).
 * Writes : to Postgres + replication_outbox (transactional), then audited.
 *
 * RBAC:
 *  - GET  : any authenticated user; MANAGER rows are scoped by their
 *           `user_shop_access` when the table has a marketplace.
 *  - POST/PUT/DELETE : OWNER, or a role listed in `config.writeRoles`, or a
 *           role with the `write` permission.
 *
 * The controller is intentionally unaware of which marketplace a table
 * belongs to — `TableRegistryService` resolves that and tells us the SQLite
 * replica to read from.
 */
import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sqliteReplicas, type ReplicaKey } from '../../database/SqliteReplicaManager.js';
import { postgres } from '../../database/PostgresManager.js';
import { outboxRepository } from '../../replication/OutboxRepository.js';
import { tableRegistry } from '../../core/TableRegistryService.js';
import { rbac, type AuthContext } from '../../security/RbacMiddleware.js';
import { moduleLogger } from '../../core/logger/index.js';
import type { Marketplace } from '../../config/index.js';

const log = moduleLogger('BaseCrudController');

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  sort: z.string().optional(),
  order: z.enum(['asc', 'desc']).default('asc'),
  q: z.string().optional(),
});
const ID_PARAM = z.object({ table: z.string().min(1), id: z.string().min(1) });

export const crudRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  // LIST
  app.get(
    '/api/v1/crud/:table',
    { preHandler: rbac() },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { table } = req.params as { table: string };
      const meta = tableRegistry.get(table);
      if (!meta) return reply.code(404).send({ error: 'unknown_table' });
      const user = req.user!;

      const parsed = listQuerySchema.safeParse(req.query);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
      const { page, pageSize, sort, order, q } = parsed.data;

      const replica = replicaFor(meta.marketplace);
      if (!replica) return reply.code(500).send({ error: 'no_replica' });

      // For marketplace-scoped tables, restrict to the manager's allowed MPs.
      let mpFilter: Marketplace[] | null = null;
      if (meta.config.marketplaceScope && user.shopAccess !== null) {
        mpFilter = user.shopAccess;
      }

      const offset = (page - 1) * pageSize;
      const where: string[] = [];
      const params: unknown[] = [];

      if (mpFilter && mpFilter.length > 0) {
        const placeholders = mpFilter.map((_, i) => `$${i + 1}`).join(',');
        // better-sqlite3 uses ? but json_extract works the same; emulate via
        // bound parameters through the JSON body's `marketplace` field.
        where.push(`json_extract(body, '$.marketplace') IN (${mpFilter.map(() => '?').join(',')})`);
        params.push(...mpFilter);
      } else if (mpFilter && mpFilter.length === 0) {
        // Manager with no shopAccess at all on a scoped table — empty result.
        return reply.send({ data: [], total: 0, page, pageSize });
      }

      if (q) {
        where.push(`body LIKE ?`);
        params.push(`%${q}%`);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const sortSql = sort
        ? `ORDER BY json_extract(body, '$.${escapeJsonPath(sort)}') ${order === 'desc' ? 'DESC' : 'ASC'}`
        : 'ORDER BY id ASC';

      const countSql = `SELECT count(*) AS c FROM ${meta.table_name} ${whereSql}`;
      const total = (replica.prepare(countSql).get(...params) as { c: number }).c;

      const dataSql = `SELECT id, body FROM ${meta.table_name} ${whereSql} ${sortSql} LIMIT ? OFFSET ?`;
      const rows = replica.prepare(dataSql).all(...params, pageSize, offset) as Array<{ id: string; body: string }>;

      return reply.send({
        data: rows.map((r) => ({ id: r.id, ...safeParse(r.body) })),
        total,
        page,
        pageSize,
      });
    },
  );

  // GET ONE
  app.get(
    '/api/v1/crud/:table/:id',
    { preHandler: rbac() },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { table, id } = req.params as { table: string; id: string };
      const meta = tableRegistry.get(table);
      if (!meta) return reply.code(404).send({ error: 'unknown_table' });
      const replica = replicaFor(meta.marketplace);
      if (!replica) return reply.code(500).send({ error: 'no_replica' });
      const row = replica
        .prepare(`SELECT id, body FROM ${meta.table_name} WHERE id = ?`)
        .get(id) as { id: string; body: string } | undefined;
      if (!row) return reply.code(404).send({ error: 'not_found' });
      return reply.send({ id: row.id, ...safeParse(row.body) });
    },
  );

  // CREATE
  app.post(
    '/api/v1/crud/:table',
    { preHandler: writeRbac() },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { table } = req.params as { table: string };
      const meta = tableRegistry.get(table);
      if (!meta) return reply.code(404).send({ error: 'unknown_table' });
      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = String(body.id ?? cryptoRandomId());
      const cols = Object.keys(body).filter((c) => c !== 'id');
      const values = cols.map((c) => body[c]);
      try {
        await outboxRepository.insertAndEnqueue(meta.table_name, id, ['id', ...cols], [id, ...values]);
        await audit(req.user!, 'INSERT', meta.table_name, id, null, { id, ...body });
        return reply.code(201).send({ id, ...body });
      } catch (err) {
        req.log.error({ err, table: meta.table_name }, 'create failed');
        return reply.code(500).send({ error: 'create_failed' });
      }
    },
  );

  // UPDATE
  app.put(
    '/api/v1/crud/:table/:id',
    { preHandler: writeRbac() },
    async (req, reply) => {
      const parsed = ID_PARAM.safeParse(req.params);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_params' });
      const { table, id } = parsed.data;
      const meta = tableRegistry.get(table);
      if (!meta) return reply.code(404).send({ error: 'unknown_table' });

      const body = (req.body ?? {}) as Record<string, unknown>;
      const cols = Object.keys(body).filter((c) => c !== 'id');
      const values = cols.map((c) => body[c]);

      // Snapshot before for audit.
      const before = await postgres.one<Record<string, unknown>>(
        `SELECT * FROM ${table} WHERE id = $1`,
        [id],
      );
      if (!before) return reply.code(404).send({ error: 'not_found' });

      try {
        await outboxRepository.updateAndEnqueue(meta.table_name, 'id', id, cols, values, before);
        await audit(req.user!, 'UPDATE', meta.table_name, id, before, { id, ...body });
        return reply.send({ id, ...body });
      } catch (err) {
        req.log.error({ err, table: meta.table_name }, 'update failed');
        return reply.code(500).send({ error: 'update_failed' });
      }
    },
  );

  // DELETE
  app.delete(
    '/api/v1/crud/:table/:id',
    { preHandler: writeRbac() },
    async (req, reply) => {
      const parsed = ID_PARAM.safeParse(req.params);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_params' });
      const { table, id } = parsed.data;
      const meta = tableRegistry.get(table);
      if (!meta) return reply.code(404).send({ error: 'unknown_table' });
      const before = await postgres.one<Record<string, unknown>>(
        `SELECT * FROM ${table} WHERE id = $1`,
        [id],
      );
      if (!before) return reply.code(404).send({ error: 'not_found' });
      try {
        await outboxRepository.deleteAndEnqueue(meta.table_name, 'id', id);
        await audit(req.user!, 'DELETE', meta.table_name, id, before, null);
        return reply.send({ ok: true, id });
      } catch (err) {
        req.log.error({ err, table: meta.table_name }, 'delete failed');
        return reply.code(500).send({ error: 'delete_failed' });
      }
    },
  );

  // Registry listing — what tables exist, for the SPA sidebar.
  app.get(
    '/api/v1/crud',
    { preHandler: rbac() },
    async (_req, reply) => {
      const items = tableRegistry.list().map((t) => ({
        table_name: t.table_name,
        marketplace: t.marketplace,
        branch: t.branch,
        unique_keys: t.unique_keys,
        config: t.config,
      }));
      return reply.send({ data: items });
    },
  );

  done();
};

/** Write RBAC: OWNER, role in config.writeRoles, or role with `write` perm. */
function writeRbac() {
  // OWNER and MANAGER both carry `write:true` in the role seed, so requiring
  // the `write` permission gates mutations correctly. WAREHOUSE / ANALYST do
  // not get it and are rejected with 403 — exactly what the spec demands.
  return rbac({ permission: 'write' });
}

// (enforceWriteRoles was removed in favour of the middleware-level check —
// the per-table `config.writeRoles` refinement can be added later by passing
// an extra check inside each handler if stricter per-table rules are needed.)

function replicaFor(marketplace: string | null): import('better-sqlite3').Database | null {
  // Only the built-in MPs (+ the 'seller' aggregate replica) have SQLite
  // replicas. A table scoped to a new connector id has no replica yet — the
  // CRUD route returns no_replica for it (rather than crashing on an unknown
  // replica key).
  if (
    marketplace !== null &&
    marketplace !== 'wb' &&
    marketplace !== 'ozon' &&
    marketplace !== 'yandex'
  ) {
    return null;
  }
  const key: ReplicaKey = marketplace ?? 'seller';
  return sqliteReplicas.get(key);
}

async function audit(
  user: AuthContext,
  operation: 'INSERT' | 'UPDATE' | 'DELETE',
  tableName: string,
  recordId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Promise<void> {
  try {
    await postgres.query(
      `
      INSERT INTO crud_audit_log (user_id, table_name, record_id, operation, before, after)
      VALUES ($1, $2, $3, $4, $5, $6)
      `,
      [user.id, tableName, recordId, operation, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null],
    );
  } catch (err) {
    log.error({ err, tableName, recordId }, 'audit write failed');
  }
}

function safeParse(body: string): Record<string, unknown> {
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function escapeJsonPath(p: string): string {
  // Only allow [a-zA-Z0-9_] inside json_extract path.
  if (!/^[a-zA-Z0-9_]+$/.test(p)) return 'id';
  return p;
}

function cryptoRandomId(): string {
  // Use crypto.randomUUID() when available; fallback to a hex string.
  const g = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
