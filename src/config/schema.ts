/**
 * Pure configuration schema + validator.
 *
 * This file has NO side effects: it does not read .env, create directories,
 * or exit the process. That makes it safe to import from the bootstrap entry
 * (src/entry.ts) BEFORE the rest of the app is loaded — so an invalid
 * environment can be reported over HTTP (degraded "config error" mode) instead
 * of crashing the process at import time.
 *
 * The side-effecting `config` singleton (dotenv load + directory creation +
 * `process.exit` safety net) lives in `./index.ts`.
 */
import { z } from 'zod';

const boolString = z
  .string()
  .transform((v) => v.toLowerCase() === 'true' || v === '1');

export const configSchema = z.object({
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

  SQLITE_DIR: z.string().default('/data/mss/sqlite'),

  // Variant 2: active structure selection. 'default' = single-structure mode
  // (existing `public` schema + SQLITE_DIR root replicas — backward compatible).
  // Any other value addresses a specific structure's schema (struct_<id>) and
  // its replicas under SQLITE_DIR/<id>/.
  STRUCTURE_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, 'STRUCTURE_ID must be alphanumeric / dash / underscore')
    .optional()
    .default('default'),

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

  // Project identity — each subdivision (structure) may carry its own name
  // (shown in the UI header/login) and a stable id sent on outbound MP/proxyAPI
  // calls for request attribution (who / which process made the call) on the
  // external side. Set PROJECT_ID per subdivision for tracking.
  PROJECT_NAME: z.string().min(1).default('MSS'),
  PROJECT_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, 'PROJECT_ID must be alphanumeric / dash / underscore')
    .default('mss-default'),
  // Base URL of the proxyAPI microservice (handles MP errors / validation /
  // rate limits). When set, the proxyAPI token is auto-obtained from
  // `<PROXY_API_BASE_URL>/api/v1/auth/login` using stored email+password.
  PROXY_API_BASE_URL: z.string().optional().default(''),

  GOOGLE_SERVICE_ACCOUNT_PATH: z
    .string()
    .default('/data/mss/google/service-account.json'),
  GOOGLE_SPREADSHEET_ID: z.string().optional().default(''),

  FRONTEND_DIST_DIR: z.string().default('./dist/frontend'),

  BACKUP_DIR: z.string().default('/data/mss/backups'),
  BACKUP_KEEP_DAYS: z.coerce.number().int().positive().default(14),

  REPLICATION_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  REPLICATION_BATCH_SIZE: z.coerce.number().int().positive().default(500),
});

export type AppConfig = z.infer<typeof configSchema>;

export interface ConfigIssue {
  path: string;
  message: string;
}

export type ValidateEnvResult =
  | { success: true; data: AppConfig }
  | { success: false; issues: ConfigIssue[] };

/**
 * Validate the process environment against the schema. Pure — no side effects,
 * never exits. Returns either the validated config or a flat list of issues.
 */
export function validateEnv(env: NodeJS.ProcessEnv = process.env): ValidateEnvResult {
  const r = configSchema.safeParse(env);
  if (r.success) return { success: true, data: r.data };
  return {
    success: false,
    issues: r.error.issues.map((i) => ({
      path: i.path.join('.') || '(root)',
      message: i.message,
    })),
  };
}
