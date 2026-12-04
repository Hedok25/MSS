/**
 * Centralised, zod-validated configuration.
 *
 * Every environment variable the service depends on is read here exactly once
 * and validated at boot. If a value is missing or malformed the process exits
 * with a clear error — no silent fallbacks.
 */
import { z } from 'zod';
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';

// .env is optional in production (Amvera injects env); it is convenient locally.
if (process.env.NODE_ENV !== 'production') {
  try {
    loadEnv();
  } catch {
    /* .env absent — fine, env vars come from the process */
  }
}

const boolString = z
  .string()
  .transform((v) => v.toLowerCase() === 'true' || v === '1');

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  LOG_PRETTY: boolString.default('false'),

  PG_HOST: z.string().default('127.0.0.1'),
  PG_PORT: z.coerce.number().int().positive().default(5432),
  PG_DATABASE: z.string().min(1),
  PG_USER: z.string().min(1),
  PG_PASSWORD: z.string(),
  PG_SSL: boolString.default('false'),
  PG_SSL_REJECT_UNAUTHORIZED: boolString.default('true'),
  PG_POOL_MAX: z.coerce.number().int().positive().default(20),
  PG_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),

  SQLITE_DIR: z.string().default('/data/mp-service/sqlite'),

  ENCRYPTION_KEY: z
    .string()
    .length(64, 'ENCRYPTION_KEY must be 64 hex chars (32 bytes) for AES-256-GCM'),
  JWT_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(10).max(15).default(12),

  ADMIN_EMAIL: z.string().email(),
  ADMIN_PASSWORD: z.string().min(8),

  WB_API_TOKEN: z.string().optional().default(''),
  OZON_CLIENT_ID: z.string().optional().default(''),
  OZON_API_KEY: z.string().optional().default(''),
  YANDEX_CAMPAIGN_ID: z.string().optional().default(''),
  YANDEX_TOKEN: z.string().optional().default(''),

  MP_HTTP_PROXY: z.string().optional().default(''),

  GOOGLE_SERVICE_ACCOUNT_PATH: z
    .string()
    .default('/data/mp-service/google/service-account.json'),
  GOOGLE_SPREADSHEET_ID: z.string().optional().default(''),

  FRONTEND_DIST_DIR: z.string().default('./dist/frontend'),

  BACKUP_DIR: z.string().default('/data/mp-service/backups'),
  BACKUP_KEEP_DAYS: z.coerce.number().int().positive().default(14),

  REPLICATION_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  REPLICATION_BATCH_SIZE: z.coerce.number().int().positive().default(500),
});

export type AppConfig = z.infer<typeof Schema>;

function build(): AppConfig {
  const parsed = Schema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error('❌ Invalid environment configuration:\n');
    for (const issue of parsed.error.issues) {
      // eslint-disable-next-line no-console
      console.error(`  • ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
    process.exit(1);
  }
  const cfg = parsed.data;

  // Ensure runtime directories exist (they live on the persistent volume).
  for (const dir of [cfg.SQLITE_DIR, cfg.BACKUP_DIR]) {
    const abs = resolve(dir);
    if (!existsSync(abs)) mkdirSync(abs, { recursive: true });
  }
  return cfg;
}

export const config: AppConfig = build();

export const isProduction = config.NODE_ENV === 'production';
export const isDev = config.NODE_ENV === 'development';

/** Logical marketplace identifiers, used everywhere across the codebase. */
export const MARKETPLACES = ['wb', 'ozon', 'yandex'] as const;
export type Marketplace = (typeof MARKETPLACES)[number];
