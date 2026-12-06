/**
 * Admin users & roles routes — OWNER-only.
 *
 *  - GET    /api/v1/admin/users            list users (no password_hash)
 *  - POST   /api/v1/admin/users            create user (OWNER, MANAGER, ...)
 *  - PATCH  /api/v1/admin/users/:id        activate/deactivate, change role
 *  - POST   /api/v1/admin/users/:id/access grant marketplace access to a manager
 *  - DELETE /api/v1/admin/users/:id/access/:marketplace revoke
 *  - GET    /api/v1/admin/roles            list roles + permissions
 *  - POST   /api/v1/admin/api-keys         issue an API key (returns plaintext once)
 *  - GET    /api/v1/admin/audit            recent audit log entries
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { postgres } from '../../database/PostgresManager.js';
import { authService } from '../../security/AuthService.js';
import { rbac } from '../../security/RbacMiddleware.js';
import { ROLE_NAMES, type RoleName } from '../../shared/types.js';
import { connectorRegistry } from '../../api/mp/connectors.js';

const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(ROLE_NAMES),
  marketplaces: z.array(z.string().regex(/^[a-z][a-z0-9_-]*$/)).optional(),
});

const patchUserSchema = z.object({
  is_active: z.boolean().optional(),
  role: z.enum(ROLE_NAMES).optional(),
});

const accessSchema = z.object({
  marketplace: z.string().regex(/^[a-z][a-z0-9_-]*$/),
});

const apiKeySchema = z.object({
  label: z.string().min(1).max(80),
  permissions: z.record(z.unknown()).optional(),
});

export const adminUsersRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  // Require OWNER for everything in this plugin.
  app.addHook('preHandler', rbac({ roles: ['OWNER'] }));

  app.get('/api/v1/admin/users', async (_req, reply) => {
    const rows = await postgres.many<{
      id: string;
      email: string;
      role_name: RoleName;
      is_active: boolean;
      created_at: Date;
      shop_access: string[];
    }>(`
      SELECT u.id, u.email, r.name AS role_name, u.is_active, u.created_at,
             COALESCE(
               (SELECT json_agg(marketplace) FROM user_shop_access s WHERE s.user_id = u.id),
               '[]'::json
             ) AS shop_access
        FROM users u JOIN roles r ON r.id = u.role_id
       ORDER BY u.created_at DESC
    `);
    return reply.send({
      data: rows.map((r) => ({
        ...r,
        shop_access: Array.isArray(r.shop_access) ? r.shop_access : [],
        created_at: r.created_at.toISOString(),
      })),
    });
  });

  app.post('/api/v1/admin/users', async (req, reply) => {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const { email, password, role, marketplaces } = parsed.data;
    try {
      const user = await authService.registerUser(email, password, role);
      if (marketplaces && marketplaces.length > 0) {
        for (const mp of marketplaces) {
          await postgres.query(
            'INSERT INTO user_shop_access (user_id, marketplace) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [user.id, mp],
          );
        }
      }
      return reply.code(201).send({ id: user.id, email: user.email, role });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : 'create_failed' });
    }
  });

  app.patch('/api/v1/admin/users/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const parsed = patchUserSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const { is_active, role } = parsed.data;
    // Protect OWNER: never deactivate (would lock the tenant out — no one left
    // with manage_users) and never demote (same effect). UI hides the button for
    // OWNER rows; this is the server-side backstop so a direct API call can't
    // bypass it.
    if (is_active === false || role) {
      const target = await postgres.one<{ role_name: string }>(
        'SELECT r.name AS role_name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1',
        [id],
      );
      if (target?.role_name === 'OWNER') {
        return reply.code(400).send({ error: 'owner_is_protected' });
      }
    }
    if (role) {
      const roleRow = await postgres.one<{ id: string }>('SELECT id FROM roles WHERE name = $1', [role]);
      if (!roleRow) return reply.code(400).send({ error: 'unknown_role' });
      await postgres.query('UPDATE users SET role_id = $2, updated_at = now() WHERE id = $1', [id, roleRow.id]);
    }
    if (typeof is_active === 'boolean') {
      await postgres.query('UPDATE users SET is_active = $2, updated_at = now() WHERE id = $1', [id, is_active]);
    }
    return reply.send({ ok: true });
  });

  app.post('/api/v1/admin/users/:id/access', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const parsed = accessSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    await postgres.query(
      'INSERT INTO user_shop_access (user_id, marketplace) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [id, parsed.data.marketplace],
    );
    return reply.code(201).send({ ok: true });
  });

  app.delete('/api/v1/admin/users/:id/access/:marketplace', async (req, reply) => {
    const { id, marketplace } = req.params as { id: string; marketplace: string };
    await postgres.query(
      'DELETE FROM user_shop_access WHERE user_id = $1 AND marketplace = $2',
      [id, marketplace],
    );
    return reply.send({ ok: true });
  });

  app.get('/api/v1/admin/connectors', async (_req, reply) => {
    return reply.send({
      data: connectorRegistry.list().map((c) => ({
        id: c.id,
        label: c.label,
        credentialKeys: [...c.credentialKeys],
      })),
    });
  });

  app.get('/api/v1/admin/roles', async (_req, reply) => {
    const rows = await postgres.many<{ name: RoleName; permissions: Record<string, unknown> }>(
      'SELECT name, permissions FROM roles ORDER BY name',
    );
    return reply.send({ data: rows });
  });

  app.post('/api/v1/admin/api-keys', async (req, reply) => {
    const parsed = apiKeySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const user = req.user!;
    const plain = await authService.generateApiKey(user.id, parsed.data.label, parsed.data.permissions ?? {});
    return reply.code(201).send({ api_key: plain });
  });

  app.get('/api/v1/admin/audit', async (req, reply) => {
    const limit = Math.min(Number((req.query as { limit?: string }).limit ?? 100), 500);
    const rows = await postgres.many<{
      id: string;
      user_id: string | null;
      table_name: string;
      record_id: string;
      operation: string;
      created_at: Date;
    }>(
      `SELECT id, user_id, table_name, record_id, operation, created_at
         FROM crud_audit_log
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit],
    );
    return reply.send({
      data: rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    });
  });

  done();
};
