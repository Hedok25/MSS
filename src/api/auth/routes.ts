/**
 * Auth routes — POST /api/v1/auth/login, POST /api/v1/auth/refresh,
 * GET /api/v1/auth/me, POST /api/v1/auth/logout.
 *
 * `login` and `refresh` are public (rate-limited globally). `me` and `logout`
 * require an access token.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { authService, AuthError } from '../../security/AuthService.js';
import { requireAuth } from '../../security/RbacMiddleware.js';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refresh_token: z.string().min(1),
});

export const authRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.post('/api/v1/auth/login', async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    }
    try {
      const pair = await authService.login(parsed.data.email, parsed.data.password);
      return reply.send(pair);
    } catch (err) {
      if (err instanceof AuthError) return reply.code(401).send({ error: err.message });
      req.log.error({ err }, 'login failed');
      return reply.code(500).send({ error: 'internal' });
    }
  });

  app.post('/api/v1/auth/refresh', async (req, reply) => {
    const parsed = refreshSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    }
    try {
      const pair = await authService.refreshToken(parsed.data.refresh_token);
      return reply.send(pair);
    } catch (err) {
      if (err instanceof AuthError) return reply.code(401).send({ error: err.message });
      req.log.error({ err }, 'refresh failed');
      return reply.code(500).send({ error: 'internal' });
    }
  });

  app.get(
    '/api/v1/auth/me',
    { preHandler: requireAuth },
    async (req, reply) => {
      const user = req.user;
      if (!user) return reply.code(401).send({ error: 'no_context' });
      return reply.send({
        id: user.id,
        email: user.email,
        role: user.role,
        permissions: user.permissions,
        shopAccess: user.shopAccess,
      });
    },
  );

  app.post(
    '/api/v1/auth/logout',
    { preHandler: requireAuth },
    async (req, reply) => {
      if (req.user) await authService.revokeAllForUser(req.user.id);
      return reply.send({ ok: true });
    },
  );

  done();
};
