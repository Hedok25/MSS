/**
 * Admin config routes — runtime management of DB-backed configuration.
 *
 * Visible to OWNER, ADMIN, DIRECTOR only.
 *
 *  - GET /api/v1/admin/config/proxy-api   read the ProxyAPI config (settings row)
 *  - PUT /api/v1/admin/config/proxy-api   update it (URLs, timeout, retries,
 *                                         auth header, scope→access_type map)
 *
 * Lets operators change ProxyAPI endpoints / retry policy / scope mapping without
 * a redeploy or code edit. The cron + validator pick up changes via the
 * AppConfigService cache (60s) which is invalidated on PUT.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { rbac } from '../../security/RbacMiddleware.js';
import { appConfigService } from '../../config/AppConfigService.js';

const proxyApiConfigSchema = z.object({
  external_url: z.string(),
  internal_url: z.string().optional().default(''),
  timeout_ms: z.number().int().positive(),
  retries: z.object({
    max_attempts: z.number().int().min(1),
    base_delay_ms: z.number().int().nonnegative(),
    max_delay_ms: z.number().int().nonnegative(),
  }),
  auth_header_key: z.string().min(1),
  auth_header_prefix: z.string(),
  auth_me_path: z.string().min(1),
  auth_login_path: z.string().min(1),
  scope_access_map: z.object({
    read_scope: z.string(),
    write_scope: z.string(),
    read_tier: z.string(),
    read_write_tier: z.string(),
    none_tier: z.string(),
  }),
});

export const configRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.addHook('preHandler', rbac({ roles: ['OWNER', 'ADMIN', 'DIRECTOR'] }));

  app.get('/api/v1/admin/config/proxy-api', async (_req, reply) => {
    const data = await appConfigService.getProxyApiConfig();
    return reply.send({ data });
  });

  app.put('/api/v1/admin/config/proxy-api', async (req, reply) => {
    const parsed = proxyApiConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const idNum = req.user?.id ? Number(req.user.id) : NaN;
    const updatedBy = Number.isFinite(idNum) ? idNum : null;
    const data = await appConfigService.setProxyApiConfig(parsed.data, updatedBy);
    return reply.send({ data });
  });

  done();
};
