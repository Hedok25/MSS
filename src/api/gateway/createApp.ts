/**
 * createApp — builds the Fastify instance.
 *
 * Composition order:
 *   1. Fastify instance with Pino logger bridged in (so request logs share the
 *      same sink as the rest of the service).
 *   2. A `onRequest` hook that attaches `req.id` to every log line.
 *   3. Plugins (helmet / rate-limit / cors / swagger).
 *   4. Health & auth routes (always available).
 *   5. Caller-supplied route modules (seller, admin, mp, crud) registered by
 *      `attachRoutes` from index.ts so this file stays dependency-light.
 *   6. Static SPA serve + fallback (last, so it wins for non-API GETs).
 */
import Fastify, { type FastifyInstance, type FastifyPluginCallback, type FastifyBaseLogger } from 'fastify';
import { randomUUID } from 'node:crypto';
import { registerPlugins } from './plugins.js';
import { registerStatic } from './staticServe.js';
import { healthRoutes } from '../health/routes.js';
import { authRoutes } from '../auth/routes.js';
import { config } from '../../config/index.js';
import { logger } from '../../core/logger/index.js';
import { moduleLogger } from '../../core/logger/index.js';

const log = moduleLogger('gateway:createApp');

export interface CreateAppOptions {
  /** Extra route plugins to mount after the core routes. */
  routePlugins?: FastifyPluginCallback[];
}

export async function createApp(opts: CreateAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger.child({ module: 'http' }) as unknown as FastifyBaseLogger,
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024, // 2 MiB
    genReqId: () => randomUUID(),
    disableRequestLogging: false,
  });

  // Attach our own request-id bridge (Pino already logs it, this is for
  // downstream services that read it from the response header).
  app.addHook('onRequest', async (req) => {
    req.headers['x-request-id'] = req.id;
  });

  await registerPlugins(app);

  // Core routes
  await app.register(healthRoutes);
  await app.register(authRoutes);

  // Caller-supplied routes (seller, admin, mp, crud, schedules).
  for (const plugin of opts.routePlugins ?? []) {
    await app.register(plugin);
  }

  // SPA static serve MUST be registered last so its fallback catches non-API.
  await registerStatic(app);

  log.info('fastify app created');
  return app;
}
