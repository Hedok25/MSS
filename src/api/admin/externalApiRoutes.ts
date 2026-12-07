/**
 * Admin routes for the external-API catalog (Tasks 1 + 2).
 *
 * Visible to OWNER / ADMIN / DIRECTOR.
 *   GET /api/v1/admin/external-apis                list every API + endpoints + headers
 *   PUT /api/v1/admin/external-apis/:apiKind       upsert an API (full-spec replace:
 *                                                   base url, timeout, retries, endpoints[],
 *                                                   headers[]). Endpoints/headers are
 *                                                   deleted + reinserted in one transaction.
 *
 * This is the runtime UI for "configure endpoints / headers in settings, not in
 * code". Business code reads the same rows via ExternalApiRepository (60s cache,
 * invalidated on PUT).
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { rbac } from '../../security/RbacMiddleware.js';
import { externalApiRepository } from '../../core/external/ExternalApiRepository.js';

const endpointSchema = z.object({
  code: z.string().min(1),
  method: z.string().min(1).default('GET'),
  path: z.string().min(1),
  full_url_override: z.string().nullable().optional(),
  label: z.string().optional().default(''),
  comment: z.string().optional().default(''),
});

const headerSchema = z.object({
  header_key: z.string().min(1),
  header_value: z.string(),
  is_secret: z.boolean().optional().default(false),
  comment: z.string().optional().default(''),
});

const upsertSchema = z.object({
  name: z.string().min(1),
  base_url: z.string().default(''),
  internal_url: z.string().optional().default(''),
  timeout_ms: z.number().int().positive().default(15000),
  retries: z.object({
    max_attempts: z.number().int().min(1),
    base_delay_ms: z.number().int().nonnegative(),
    max_delay_ms: z.number().int().nonnegative(),
  }).default({ max_attempts: 3, base_delay_ms: 1000, max_delay_ms: 8000 }),
  comment: z.string().optional().default(''),
  endpoints: z.array(endpointSchema).default([]),
  headers: z.array(headerSchema).default([]),
});

export const externalApiRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.addHook('preHandler', rbac({ roles: ['OWNER', 'ADMIN', 'DIRECTOR'] }));

  app.get('/api/v1/admin/external-apis', async (_req, reply) => {
    const data = await externalApiRepository.listAll();
    return reply.send({ data });
  });

  app.put('/api/v1/admin/external-apis/:apiKind', async (req, reply) => {
    const { apiKind } = req.params as { apiKind: string };
    const parsed = upsertSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const idNum = req.user?.id ? Number(req.user.id) : NaN;
    await externalApiRepository.upsertSpec(
      { api_kind: apiKind, ...parsed.data },
      Number.isFinite(idNum) ? idNum : null,
    );
    return reply.send({ ok: true });
  });

  done();
};
