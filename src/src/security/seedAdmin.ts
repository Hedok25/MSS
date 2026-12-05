/**
 * First-run bootstrap: if there are no users, create the OWNER admin from
 * ADMIN_EMAIL / ADMIN_PASSWORD. Also persists marketplace tokens to
 * `encrypted_secrets` when they are present in env but missing from the DB.
 *
 * Idempotent: safe to run on every start.
 */
import { config, MARKETPLACES } from '../config/index.js';
import { postgres } from '../database/PostgresManager.js';
import { authService } from './AuthService.js';
import { cryptoService } from './CryptoService.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('seedAdmin');

interface CountRow {
  cnt: string;
}

async function ensureAdmin(): Promise<void> {
  const row = await postgres.one<CountRow>('SELECT count(*)::text AS cnt FROM users');
  const count = Number(row?.cnt ?? 0);
  if (count > 0) {
    log.info({ count }, 'users already present — skipping admin bootstrap');
    return;
  }
  log.info('no users found — bootstrapping OWNER from env');
  await authService.registerUser(config.ADMIN_EMAIL, config.ADMIN_PASSWORD, 'OWNER');
  log.info({ email: config.ADMIN_EMAIL }, 'OWNER created');
}

/**
 * For each MP credential present in env but missing from encrypted_secrets,
 * encrypt & store it. After this, env values may be removed.
 */
async function ensureSecrets(): Promise<void> {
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
    if (existing !== null) continue;
    await cryptoService.store(key, value);
    log.info({ key }, 'secret migrated from env to encrypted_secrets');
  }
  // Sanity log: which marketplaces have all required credentials.
  const all = await cryptoService.loadMany(map.map((m) => m.key));
  for (const mp of MARKETPLACES) {
    const ok =
      (mp === 'wb' && !!all['wb:token']) ||
      (mp === 'ozon' && !!all['ozon:client_id'] && !!all['ozon:api_key']) ||
      (mp === 'yandex' && !!all['yandex:campaign_id'] && !!all['yandex:token']);
    log.info({ mp, configured: ok }, 'marketplace credentials status');
  }
}

async function main(): Promise<void> {
  await ensureAdmin();
  await ensureSecrets();
  await postgres.end();
}

main().catch((err) => {
  log.error({ err }, 'seedAdmin failed');
  process.exitCode = 1;
});
