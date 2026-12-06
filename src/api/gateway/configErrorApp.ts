/**
 * configErrorApp — minimal HTTP listener started when the environment fails
 * zod validation at boot.
 *
 * This is the EARLIEST failure mode (before `config` is even built), so it must
 * NOT import `config` or any module that transitively imports it — otherwise
 * the side-effecting `config/index.ts` would `process.exit(1)` first. It reads
 * PORT/HOST directly from process.env (with the same defaults as the schema).
 *
 * Response routing:
 *   - `/api/*` and `Accept: application/json` → structured JSON 503 (operators,
 *     health probes, SDKs).
 *   - everything else (browsers hitting `/`, SPA deep links, a wildcard Accept) → a branded
 *     HTML "stub" page (503) so the user sees a readable message instead of raw
 *     JSON. `/api/v1/health` stays 200 `config_error` so a liveness probe keeps
 *     the container alive instead of crash-looping.
 *
 * `ConfigIssue` is imported as a TYPE only — erased at compile time, so this
 * module has zero runtime dependency on the config layer.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import type { ConfigIssue } from '../../config/schema.js';
import { renderFatalErrorHtml, wantsHtmlPage, type ErrorPageData } from './errorPage.js';

export interface ConfigErrorPayload {
  error: string;
  code: 'CONFIG_INVALID';
  issues: ConfigIssue[];
  hint: string;
}

function buildPayload(issues: ConfigIssue[]): ConfigErrorPayload {
  return {
    error: 'invalid environment configuration — service stopped',
    code: 'CONFIG_INVALID',
    issues,
    hint:
      'Заполните обязательные переменные окружения и перезапустите контейнер: ' +
      'PG_DATABASE, PG_USER, PG_PASSWORD, ENCRYPTION_KEY (64 hex-символа), ' +
      'JWT_SECRET (≥16), JWT_REFRESH_SECRET (≥16), ADMIN_EMAIL, ADMIN_PASSWORD (≥8). ' +
      'Полный список некорректных полей — в поле issues.',
  };
}

function buildPageData(issues: ConfigIssue[]): ErrorPageData {
  return {
    code: 'CONFIG_INVALID',
    message: 'Неверная конфигурация окружения — обязательные переменные не заданы или некорректны.',
    hint:
      'Задайте обязательные переменные окружения (PG_USER, PG_PASSWORD, PG_DATABASE, ' +
      'ENCRYPTION_KEY — 64 hex-символа, JWT_SECRET и JWT_REFRESH_SECRET — ≥16 символов, ' +
      'ADMIN_EMAIL, ADMIN_PASSWORD — ≥8) и перезапустите контейнер. Список ниже.',
    issues,
  };
}

export async function startConfigErrorServer(issues: ConfigIssue[]): Promise<FastifyInstance> {
  const portNum = Number(process.env.PORT);
  const port = Number.isFinite(portNum) && portNum > 0 ? portNum : 3000;
  const host = process.env.HOST && process.env.HOST.length > 0 ? process.env.HOST : '0.0.0.0';

  const app = Fastify({ logger: false, trustProxy: true, disableRequestLogging: true });
  const payload = buildPayload(issues);
  const html = renderFatalErrorHtml(buildPageData(issues));

  app.get('/api/v1/health', async (_req, reply) =>
    reply.send({ status: 'config_error', code: 'CONFIG_INVALID', uptime: process.uptime() }),
  );
  app.get('/api/v1/health/ready', async (_req, reply) =>
    reply.code(503).send({ status: 'not_ready', ...payload }),
  );

  // Browser → HTML stub; API client → JSON. Both 503.
  app.setNotFoundHandler((req, reply) => {
    // eslint-disable-next-line no-console
    console.warn(`[CONFIG_INVALID] ${req.method} ${req.url} — serving config error (503)`);
    if (wantsHtmlPage(req)) return reply.type('text/html; charset=utf-8').code(503).send(html);
    return reply.code(503).send(payload);
  });
  app.setErrorHandler((_err, req, reply) => {
    if (wantsHtmlPage(req)) return reply.type('text/html; charset=utf-8').code(503).send(html);
    return reply.code(503).send(payload);
  });

  // Bind to 0.0.0.0: HOST (external route in containers) is not bindable; binding
  // to it would crash the stub server before it can serve the error page. `host`
  // (the external hostname, for display) is kept only for the log line below.
  await app.listen({ host: '0.0.0.0', port });

  // eslint-disable-next-line no-console
  console.error(
    `[CONFIG_INVALID] mss running in CONFIG-ERROR mode — every HTTP response returns the ` +
      `startup config error (503). Invalid fields:\n` +
      issues.map((i) => `  • ${i.path}: ${i.message}`).join('\n') +
      `\n[url] http://${host}:${port}`,
  );

  const shutdown = async (signal: string) => {
    // eslint-disable-next-line no-console
    console.info(`[CONFIG_INVALID] shutdown (${signal})`);
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  return app;
}
