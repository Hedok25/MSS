/**
 * Static file serving for the built SPA + SPA fallback.
 *
 *  - `prefix: '/'` serves `dist/frontend` (config.FRONTEND_DIST_DIR).
 *  - Any GET that does NOT start with `/api/` and is not a static asset falls
 *    back to `index.html` so client-side routing works on refresh.
 *  - If the bundle does not exist (e.g. backend deployed standalone), the
 *    plugin is skipped — the API still works.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { config } from '../../config/index.js';
import { moduleLogger } from '../../core/logger/index.js';

const log = moduleLogger('gateway:static');

export async function registerStatic(app: FastifyInstance): Promise<void> {
  const distDir = resolve(config.FRONTEND_DIST_DIR);
  if (!existsSync(distDir)) {
    log.warn({ distDir }, 'frontend bundle missing — API-only mode');
    // Minimal root so GET / returns something sensible instead of 404.
    app.get('/', async (_req: FastifyRequest, reply: FastifyReply) => {
      reply.type('text/plain').send('mp-service API — frontend bundle not built. See /api/v1/docs');
    });
    return;
  }

  await app.register(fastifyStatic, {
    root: distDir,
    prefix: '/',
    wildcard: false, // we handle the SPA fallback manually below
    cacheControl: true,
    maxAge: '7d',
    extensions: ['html'],
    decorateReply: true,
  });

  // SPA fallback — must run AFTER plugin registration.
  app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
    const url = req.url.split('?')[0] ?? '';
    if (url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'not_found' });
    }
    // Serve index.html for any non-API GET (client router takes over).
    if (req.method === 'GET') {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found' });
  });

  log.info({ distDir }, 'static SPA served');
}
