/**
 * Centralised, zod-validated configuration — side-effecting singleton.
 *
 * The pure schema + validator live in `./schema.ts` so the bootstrap entry
 * (src/entry.ts) can check the environment BEFORE importing the rest of the
 * app. An invalid environment is reported over HTTP (config-error degraded
 * mode) instead of crashing the process at import time.
 *
 * This module still loads .env, validates, creates runtime directories, and
 * exports the `config` singleton. The `process.exit(1)` below is a SAFETY NET
 * only — `entry.ts` validates first and never imports this module when env is
 * invalid, so that branch is not reached in normal startup.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { validateEnv, type AppConfig } from './schema.js';

export type { AppConfig } from './schema.js';

// .env is optional in production (Amvera injects env); it is convenient locally.
if (process.env.NODE_ENV !== 'production') {
  try {
    loadEnv();
  } catch {
    /* .env absent — env vars come from the process */
  }
}

function build(): AppConfig {
  const r = validateEnv(process.env);
  if (!r.success) {
    // eslint-disable-next-line no-console
    console.error('❌ Invalid environment configuration:\n');
    for (const issue of r.issues) {
      // eslint-disable-next-line no-console
      console.error(`  • ${issue.path}: ${issue.message}`);
    }
    // Safety net only. entry.ts validates first and never imports this module
    // when env is invalid, so this branch is not reached in normal startup.
    process.exit(1);
  }
  const cfg = r.data;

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
