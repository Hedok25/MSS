/**
 * degradedApp — minimal HTTP listener started when a fatal startup error
 * prevents the full service from initialising.
 *
 * Instead of `process.exit(1)`, the process stays alive and listens on
 * config.PORT. Every request gets the structured startup error (HTTP 503) so an
 * operator can curl the service and read what went wrong, while an orchestrator
 * healthcheck fails fast and the container stays reachable for diagnostics.
 *
 * Response routing:
 *   - `/api/*` and `Accept: application/json` → structured JSON 503 (operators,
 *     probes, SDKs) — includes the error code/stage/hint (and the message;
 *     stack only in development).
 *   - everything else (browsers hitting `/`, SPA deep links) → a branded HTML
 *     "stub" page (503) so the user sees a readable message instead of raw JSON.
 *   - `/api/v1/health` returns `degraded` (HTTP 200) so a liveness probe sees
 *     the process is up; readiness returns 503.
 *
 * `cleanup` is invoked on SIGINT/SIGTERM to release whatever resources the
 * (possibly partial) init opened — each step there is expected to be guarded.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { config } from '../../config/index.js';
import { logger, moduleLogger } from '../../core/logger/index.js';
import { renderFatalErrorHtml, wantsHtmlPage, type ErrorPageData } from './errorPage.js';

const log = moduleLogger('degraded');

export interface StartupFailure {
  code: string;
  hint: string;
  stage: string;
  err: unknown;
}

interface FailurePayload {
  error: string;
  code: string;
  stage: string;
  hint: string;
  fatal: {
    type: string;
    message: string;
    code?: string;
    stack?: string;
  };
}

function buildPayload(f: StartupFailure): FailurePayload {
  const e = f.err as { name?: string; message?: string; code?: string; stack?: string } | undefined;
  return {
    error: 'fatal startup error — service stopped',
    code: f.code,
    stage: f.stage,
    hint: f.hint,
    fatal: {
      type: e?.name ?? 'Error',
      message: e?.message ?? String(f.err),
      code: e?.code,
      // The full stack is helpful locally; hide it from production responses.
      // It stays in the server logs at `fatal` level for debugging.
      stack: config.NODE_ENV === 'development' ? e?.stack : undefined,
    },
  };
}

function buildPageData(f: StartupFailure): ErrorPageData {
  const e = f.err as { message?: string } | undefined;
  return {
    code: f.code,
    message: e?.message ?? String(f.err),
    hint: f.hint,
    stage: f.stage,
  };
}

export async function startDegradedServer(
  failure: StartupFailure,
  cleanup: () => Promise<void>,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    trustProxy: true,
    disableRequestLogging: true,
  });

  const payload = buildPayload(failure);
  const html = renderFatalErrorHtml(buildPageData(failure));

  // Liveness: process is up (so a liveness probe doesn't restart the container
  // before an operator can read the error).
  app.get('/api/v1/health', async (_req, reply) => {
    return reply.send({
      status: 'degraded',
      code: failure.code,
      stage: failure.stage,
      uptime: process.uptime(),
    });
  });

  // Readiness: not ready (503) — orchestrator won't route traffic here.
  app.get('/api/v1/health/ready', async (_req, reply) => {
    return reply.code(503).send({ status: 'not_ready', ...payload });
  });

  // Browser → HTML stub; API client → JSON. Both 503.
  app.setNotFoundHandler((req, reply) => {
    log.warn({ method: req.method, url: req.url, code: failure.code }, 'request served in degraded mode');
    if (wantsHtmlPage(req)) return reply.type('text/html; charset=utf-8').code(503).send(html);
    return reply.code(503).send(payload);
  });

  app.setErrorHandler((err, req, reply) => {
    log.error({ err, url: req.url }, 'error while handling request in degraded mode');
    if (wantsHtmlPage(req)) return reply.type('text/html; charset=utf-8').code(503).send(html);
    return reply.code(503).send(payload);
  });

  // Bind to 0.0.0.0 (HOST is the external route in containers, not bindable).
  await app.listen({ host: '0.0.0.0', port: config.PORT });

  logger.warn(
    { url: `http://${config.HOST}:${config.PORT}`, code: failure.code, stage: failure.stage },
    'mss running in DEGRADED mode — startup error is returned on every HTTP response (503)',
  );

  const shutdown = async (signal: string) => {
    log.info({ signal }, 'shutdown initiated (degraded mode)');
    try {
      await app.close();
      await cleanup();
      log.info('shutdown complete (degraded mode)');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'shutdown error (degraded mode)');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  return app;
}
