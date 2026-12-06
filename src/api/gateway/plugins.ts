/**
 * Plugin registration for the Fastify gateway.
 *
 *  - helmet     : secure headers
 *  - rate-limit : per-IP request throttling
 *  - cors       : allow the SPA origin (same process, but explicit is safer)
 *  - swagger    : OpenAPI docs at /api/v1/docs
 *  - jwt        : registered for `.jwt.sign/.verify` helpers, but the actual
 *                 token verification is done by RbacMiddleware (jsonwebtoken).
 *
 * The Fastify instance is created by `createApp.ts`; this file only attaches
 * plugins so plugins can be tested / replaced independently.
 */
import type { FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from '../../config/index.js';
import { moduleLogger } from '../../core/logger/index.js';

const log = moduleLogger('gateway:plugins');

export async function registerPlugins(app: FastifyInstance): Promise<void> {
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        // The SPA is served from the same origin; allow inline styles/scripts
        // because Vite injects them, plus connect to self for the API.
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'"],
      },
    },
  });

  await app.register(rateLimit, {
    max: 200,
    timeWindow: '1 minute',
    // Stricter limit on auth endpoints to blunt brute force. Use req.url (raw
    // path, available pre-routing) — request.routerPath is deprecated (FSTDEP017)
    // and is undefined at the rate-limit onRequest stage, so the auth bucket never
    // engaged before. Prefix match on /api/v1/auth groups login/refresh together.
    keyGenerator: (req) => `${req.ip}:${req.url?.startsWith('/api/v1/auth') ? 'auth' : 'default'}`,
    errorResponseBuilder: (_req, ctx) => ({
      error: 'rate_limited',
      retry_after_seconds: Math.ceil((ctx.ttl ?? 60) / 1000),
    }),
  });

  await app.register(cors, {
    origin: true, // same-origin in production; allows localhost dev
    credentials: true,
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'mss API',
        description: 'Marketplace analytics platform (WB / Ozon / Yandex)',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
  });
  await app.register(swaggerUi, {
    routePrefix: '/api/v1/docs',
    uiConfig: { docExpansion: 'list', deepLinking: false },
    staticCSP: true,
    transformSpecificationClone: true,
  });

  log.info('gateway plugins registered');
}
