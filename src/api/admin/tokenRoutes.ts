/**
 * Admin token routes — manage every marketplace / proxyAPI token.
 *
 * Visible to OWNER, ADMIN, DIRECTOR only. Temporary tokens (is_temporary) are
 * never listed (they are obtained from MP APIs for short-lived branch access
 * and stored just for reuse — not for the UI). The header map (mp_tokens.headers)
 * is encrypted at rest by TokenService; only metadata is returned.
 *
 *  - GET    /api/v1/admin/tokens         list (metadata, no temp)
 *  - POST   /api/v1/admin/tokens         create
 *  - PATCH  /api/v1/admin/tokens/:id     update
 *  - DELETE /api/v1/admin/tokens/:id     delete
 *  - POST   /api/v1/admin/tokens/check   trigger validity check now
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { rbac } from '../../security/RbacMiddleware.js';
import { tokenService } from '../../security/TokenService.js';

const KINDS = [
  'proxy_api', 'wb', 'ozon', 'yandex',
  'wb_temp', 'ozon_temp', 'yandex_temp',
] as const;

const nullableString = z.preprocess((v) => (v === '' ? null : v), z.string().nullable().optional());

const tokenSchema = z.object({
  kind: z.enum(KINDS),
  connector_id: nullableString,
  label: z.string().min(1).max(120),
  access_branch: nullableString,
  access_type: nullableString,
  expires_at: nullableString,
  headers: z.record(z.string()),
  is_temporary: z.boolean().optional(),
});

export const tokenRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.addHook('preHandler', rbac({ roles: ['OWNER', 'ADMIN', 'DIRECTOR'] }));

  app.get('/api/v1/admin/tokens', async (_req, reply) => {
    const data = await tokenService.list(false);
    return reply.send({ data });
  });

  // Detail (metadata + decrypted headers) — used by the edit modal to show the
  // previously entered key/value rows. OWNER/ADMIN/DIRECTOR only (preHandler).
  app.get('/api/v1/admin/tokens/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const data = await tokenService.getDetail(id);
    if (!data) return reply.code(404).send({ error: 'not_found' });
    return reply.send({ data });
  });

  app.post('/api/v1/admin/tokens', async (req, reply) => {
    const parsed = tokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const data = await tokenService.create(parsed.data, req.user!.id);
    return reply.code(201).send({ data });
  });

  app.patch('/api/v1/admin/tokens/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = tokenSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const data = await tokenService.update(id, parsed.data, req.user!.id);
    if (!data) return reply.code(404).send({ error: 'not_found' });
    return reply.send({ data });
  });

  app.delete('/api/v1/admin/tokens/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    await tokenService.delete(id);
    return reply.send({ ok: true });
  });

  // Manual validity check trigger (the tokens:check cron also runs it).
  app.post('/api/v1/admin/tokens/check', async (_req, reply) => {
    await tokenService.checkAllValidity();
    const data = await tokenService.list(false);
    return reply.send({ data });
  });

  done();
};
