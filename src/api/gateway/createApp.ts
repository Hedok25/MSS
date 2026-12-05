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
 *   7. setErrorHandler / setNotFoundHandler — runtime errors are returned as
 *      structured JSON; the process never crashes on a request error.
 */
import Fastify, {
  type FastifyInstance,
  type FastifyPluginCallback,
  type FastifyBaseLogger,
  type FastifyError,
} from 'fastify';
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

  // Structured error responses: a thrown error inside any route is caught here
  // and returned as JSON with a request id. The process stays alive — runtime
  // errors never take the service down. 5xx are logged at error, 4xx at warn.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status =
      err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) {
      log.error({ err, reqId: req.id }, 'request error');
    } else {
      log.warn({ err, reqId: req.id }, 'client error');
    }
    reply.status(status).send({
      error: {
        code: (err as { code?: string }).code ?? 'INTERNAL',
        message: status >= 500 ? 'Внутренняя ошибка сервера' : err.message,
        requestId: req.id,
      },
    });
  });

  // Single not-found handler (Fastify allows only ONE per prefix). It doubles
  // as the SPA fallback: non-API GETs serve index.html so client-side routing
  // works on refresh; everything else (unknown /api paths, non-GET methods)
  // gets a structured JSON 404. `reply.sendFile` is decorated by @fastify/static
  // when the frontend bundle exists; in API-only mode it is absent and we fall
  // back to JSON.
  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0] ?? '';
    if (!url.startsWith('/api/') && req.method === 'GET' && typeof reply.sendFile === 'function') {
      return reply.sendFile('index.html');
    }
    reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: 'Маршрут не найден',
        path: req.url,
        requestId: req.id,
      },
    });
  });

  log.info('fastify app created');
  return app;
}
