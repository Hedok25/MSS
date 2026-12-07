/**
 * mss — process entry point.
 *
 * Initialisation order (matches the spec):
 *   1. Config & Logger (already imported as side effects)
 *   2. Postgres migrations
 *   3. Decrypt secrets + bootstrap OWNER admin
 *   4. SQLite full refresh
 *   5. Replication service start
 *   6. Scheduler start (loads cron rows from DB)
 *   7. Worker pool start + register all task handlers
 *   8. Fastify start (incl. static SPA serve)
 *
 * Graceful shutdown (SIGINT / SIGTERM):
 *   1. Stop Fastify (no new HTTP)
 *   2. Stop Scheduler
 *   3. Stop WorkerPool (drain current jobs)
 *   4. Stop Replication service
 *   5. Close DB connections
 *   6. Exit
 */
import { config } from './config/index.js';
import { logger, moduleLogger } from './core/logger/index.js';
import { postgres } from './database/PostgresManager.js';
import { sqliteReplicas } from './database/SqliteReplicaManager.js';
import { tableRegistry } from './core/TableRegistryService.js';
import { replicationService } from './replication/ReplicationService.js';
import { schedulerService } from './core/scheduler/SchedulerService.js';
import { workerPool } from './core/queue/WorkerPool.js';
import { registerTasks } from './core/queue/TaskRegistry.js';
import { queueService } from './core/queue/QueueService.js';
import { mpCredentialsLoader } from './api/mp/MpCredentialsLoader.js';
import { googleSheetsService } from './core/google/GoogleSheetsService.js';
import { setHealthState } from './api/health/routes.js';
import { createApp } from './api/gateway/createApp.js';
import { metricsRoutes } from './api/metrics/routes.js';
import { crudRoutes } from './api/crud/BaseCrudController.js';
import { sellerRoutes } from './api/seller/routes.js';
import { adminUsersRoutes } from './api/admin/usersRoutes.js';
import { tokenRoutes } from './api/admin/tokenRoutes.js';
import { metaRoutes } from './api/meta.js';
import { adminSchedulesRoutes } from './api/admin/schedulesRoutes.js';
import { configRoutes } from './api/admin/configRoutes.js';
import { externalApiRoutes } from './api/admin/externalApiRoutes.js';
import { gsheetsRoutes } from './api/admin/gsheetsRoutes.js';
import { replicationLag, queueDepth } from './core/metrics/index.js';
import { startDegradedServer, type StartupFailure } from './api/gateway/degradedApp.js';

const log = moduleLogger('index');

async function applyMigrations(): Promise<void> {
  // Inline migrate.ts without spawning a subprocess — keeps everything in one
  // process so Amvera's single-container model works.
  const { readdir, readFile } = await import('node:fs/promises');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const dir = join(__dirname, 'database', 'migrations');

  await postgres.query(`
    CREATE TABLE IF NOT EXISTS migrations (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  const applied = new Set(
    (await postgres.many<{ name: string }>('SELECT name FROM migrations')).map((r) => r.name),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(join(dir, file), 'utf8');
    await postgres.transaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO migrations (name) VALUES ($1)', [file]);
    });
    log.info({ file }, 'applied migration');
  }
}

async function bootstrapAdmin(): Promise<void> {
  const { authService } = await import('./security/AuthService.js');
  const { cryptoService } = await import('./security/CryptoService.js');
  const { MARKETPLACES } = await import('./config/index.js');

  const row = await postgres.one<{ cnt: string }>('SELECT count(*)::text AS cnt FROM users');
  if (Number(row?.cnt ?? 0) === 0) {
    log.info('no users found — bootstrapping OWNER from env');
    await authService.registerUser(config.ADMIN_EMAIL, config.ADMIN_PASSWORD, 'OWNER');
  }

  // Migrate env creds into encrypted_secrets when missing.
  const map: Array<{ key: string; value: string }> = [
    { key: 'wb:token', value: config.WB_API_TOKEN },
    { key: 'ozon:client_id', value: config.OZON_CLIENT_ID },
    { key: 'ozon:api_key', value: config.OZON_API_KEY },
    { key: 'yandex:campaign_id', value: config.YANDEX_CAMPAIGN_ID },
    { key: 'yandex:token', value: config.YANDEX_TOKEN },
  ];
  for (const { key, value } of map) {
    if (!value) continue;
    const existing = await cryptoService.load(key);
    if (existing === null) await cryptoService.store(key, value);
  }
  void MARKETPLACES;
}

async function main(): Promise<void> {
  log.info({ env: config.NODE_ENV, port: config.PORT }, 'mss starting');

  // Init stages, run in order. The first stage that throws is recorded and we
  // stop — but instead of exiting we enter DEGRADED MODE: a minimal HTTP
  // listener that returns the startup error (503) on every request. This keeps
  // the container reachable for diagnostics instead of dying silently.
  const stages: Array<[string, () => unknown]> = [
    ['migrations', () => applyMigrations()],
    ['secrets+admin', () => bootstrapAdmin()],
    ['mp-credentials', () => mpCredentialsLoader.load()],
    ['google-sheets', () => googleSheetsService.init()],
    ['table-registry', () => tableRegistry.load()],
    ['sqlite-open', () => sqliteReplicas.openAll()],
    ['sqlite-full-refresh', () => replicationService.fullRefresh()],
    ['replication-start', () => replicationService.start()],
    ['scheduler-start', () => schedulerService.start()],
    ['worker-pool', () => { registerTasks(); workerPool.start(); }],
  ];

  let failure: StartupFailure | null = null;
  for (const [stage, fn] of stages) {
    try {
      await fn();
    } catch (err) {
      const { code, hint } = describeStartupError(err);
      failure = { code, hint, stage, err };
      log.fatal({ err, code, stage }, 'fatal startup error — entering degraded mode');
      process.stderr.write(`\n[FATAL] ${code} @ ${stage}: ${hint}\n\n`);
      break;
    }
  }

  if (failure) {
    // Degraded mode: serve the error over HTTP, stay alive for diagnostics.
    await startDegradedServer(failure, bestEffortCleanup);
    return;
  }

  // Periodic stuck-job release + metrics refresh (every minute).
  setInterval(() => {
    void queueService.releaseStuckTasks().catch(() => undefined);
    void refreshMetrics().catch(() => undefined);
  }, 60_000).unref();

  // Fastify (normal mode) — health & auth routes are registered inside
  // createApp; here we only add the domain modules.
  const app = await createApp({
    routePlugins: [
      metaRoutes,
      metricsRoutes,
      crudRoutes,
      sellerRoutes,
      adminUsersRoutes,
      tokenRoutes,
      adminSchedulesRoutes,
      configRoutes,
      externalApiRoutes,
      gsheetsRoutes,
    ],
  });
  setHealthState({
    replication: { running: true, lag: 0 },
    scheduler: { running: true },
    workerPool: workerPool.stats(),
  });

  // Bind to all interfaces: in containers (Amvera/K8s) the HOST env var is the
  // external route (e.g. mss-g-diakonov.msk1.amvera.tech), not a bindable local
  // address — binding to it fails with EADDRNOTAVAIL and crashes the process.
  // config.HOST is kept only for the displayed URL below.
  await app.listen({ host: '0.0.0.0', port: config.PORT });
  log.info({ url: `http://${config.HOST}:${config.PORT}` }, 'fastify listening');

  // Graceful shutdown.
  const shutdown = async (signal: string) => {
    log.info({ signal }, 'shutdown initiated');
    try {
      setHealthState({
        replication: { running: false, lag: 0 },
        scheduler: { running: false },
        workerPool: { running: false, idle: 0, pending: 0 },
      });
      await app.close();               // 1. stop HTTP
      await bestEffortCleanup();       // 2..5. stop services + close DBs
      log.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'shutdown error');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Best-effort teardown of whatever services were started. Each step is guarded
 *  so a partially-initialised state (degraded mode) still shuts down cleanly. */
async function bestEffortCleanup(): Promise<void> {
  try { schedulerService.stop(); } catch (err) { log.warn({ err }, 'scheduler stop failed'); }
  try { await workerPool.stop(); } catch (err) { log.warn({ err }, 'workerPool stop failed'); }
  try { await replicationService.stop(); } catch (err) { log.warn({ err }, 'replication stop failed'); }
  try { await postgres.end(); } catch (err) { log.warn({ err }, 'postgres end failed'); }
  try { await sqliteReplicas.closeAll(); } catch (err) { log.warn({ err }, 'sqlite close failed'); }
}

async function refreshMetrics(): Promise<void> {
  const stats = await queueService.stats();
  queueDepth.set({ status: 'PENDING' }, stats.pending);
  queueDepth.set({ status: 'RUNNING' }, stats.running);
  queueDepth.set({ status: 'FAILED' }, stats.failed);
  queueDepth.set({ status: 'DONE' }, stats.done);
  replicationLag.set(replicationService.getLag());
}

/**
 * Map a thrown startup error to a stable code + an actionable, human-readable
 * hint (Russian). The point is that a fatal startup failure prints a clear
 * message a person can act on, instead of a raw stack dump that looks like a
 * crash. The full stack is still logged at `fatal` level above for debugging.
 */
function describeStartupError(err: unknown): { code: string; hint: string } {
  const e = err as { code?: string; message?: string };
  const msg = String(e?.message ?? err);
  if (e?.code === '42704' || /type "citext" does not exist/i.test(msg)) {
    return {
      code: 'DB_EXTENSION_MISSING',
      hint:
        'Расширение citext недоступно в БД. citext — trusted-расширение (PG13+); ' +
        'пользователь БД должен иметь право CREATE на текущую базу, либо расширение ' +
        'должно быть установлено суперпользователем: `CREATE EXTENSION citext;`. ' +
        'Миграция 001 теперь создаёт его автоматически, но при отсутствии прав нужен DBA.',
    };
  }
  if (e?.code === 'ECONNREFUSED' || /connect ECONNREFUSED/i.test(msg)) {
    return { code: 'DB_UNREACHABLE', hint: 'PostgreSQL недоступен. Проверьте DB_HOST/DB_PORT и сетевую доступность кластера.' };
  }
  if (e?.code === '28P01' || /authentication failed/i.test(msg)) {
    return { code: 'DB_AUTH_FAILED', hint: 'Неверные учётные данные БД. Проверьте DB_USER / DB_PASSWORD.' };
  }
  if (e?.code === '3D000' || /database .* does not exist/i.test(msg)) {
    return { code: 'DB_NOT_FOUND', hint: 'Указанная база данных не существует. Создайте её или исправьте DB_NAME.' };
  }
  if (e?.code === 'EADDRINUSE') {
    return { code: 'PORT_IN_USE', hint: `Порт ${config.PORT} занят другим процессом. Измените PORT или освободите порт.` };
  }
  if (e?.code === 'SQLITE_CANTOPEN' || /unable to open database file/i.test(msg)) {
    return {
      code: 'SQLITE_OPEN_FAILED',
      hint:
        'SQLite не может открыть файл реплики. Проверьте SQLITE_DIR — директория должна существовать и быть доступна ' +
        'для записи. На первом старте файлы создаёт сервис репликации; если путь некорректен (например, Unix-путь ' +
        '"/data/..." на Windows) или директория только для чтения, укажите корректный SQLITE_DIR.',
    };
  }
  return { code: 'STARTUP_FAILED', hint: 'Смотрите стек в логах выше. Для деталей запустите с NODE_ENV=development.' };
}

// Reaching here means the error happened OUTSIDE the init stages — typically
// the HTTP listener itself failed to bind (e.g. EADDRINUSE). Degraded mode
// can't help (we can't listen on the port), so the only option is to exit.
main().catch((err) => {
  const { code, hint } = describeStartupError(err);
  logger.fatal({ err, code }, 'fatal error — unable to start HTTP listener, service stopped');
  // Человекочитаемое сообщение в stderr — видно в логах Amvera без раскопок.
  process.stderr.write(`\n[FATAL] ${code}: ${hint}\n\n`);
  process.exit(1);
});
