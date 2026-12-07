/**
 * ProxyApiTokenValidator — validates proxy_api tokens stored in mp_tokens.
 *
 * For every non-temporary proxy_api token, calls GET /auth/me with the token's
 * stored header map (decrypted from mp_tokens.headers). All request shape (URL,
 * endpoint path, static headers) comes from the `external_apis` catalog via
 * ExternalApiRepository — this module only supplies the runtime headers the user
 * entered.
 *
 *   200        → token valid (is_valid = true).
 *   401 / 403  → token invalid (is_valid = false).
 *   other 4xx / 5xx / network → log structured, leave validity unchanged (a 5xx
 *                is a ProxyAPI outage, not an invalid token).
 *
 * The old two-step email/password → login → oAuth## flow is gone: the user now
 * provides the final Authorization header directly, so there is nothing to
 * obtain or upsert — we only probe /auth/me and flip is_valid.
 *
 * Security: the header map (Authorization) is never logged. DB writes touch
 * only is_valid / last_checked_at.
 */
import { postgres } from '../database/PostgresManager.js';
import { cryptoService } from './CryptoService.js';
import { externalApiRepository } from '../core/external/ExternalApiRepository.js';
import { proxyApiClient } from '../api/proxyapi/ProxyApiClient.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('ProxyApiTokenValidator');

class ProxyApiTokenValidator {
  /** Cron entry: validate every non-temporary proxy_api token via /auth/me. */
  async checkAllUsers(): Promise<void> {
    const spec = await externalApiRepository.getSpec('proxy_api');
    if (!spec) {
      log.warn('proxy_api not configured (external_apis row missing) — skip validation');
      return;
    }

    const tokens = await postgres.many<{ id: string; headers: string; iv: string; auth_tag: string }>(
      `SELECT id, headers, iv, auth_tag FROM mp_tokens
       WHERE kind = 'proxy_api' AND is_temporary = false`,
    );
    if (tokens.length === 0) {
      log.info('no proxy_api tokens — nothing to validate');
      return;
    }

    log.info({ count: tokens.length }, 'proxy_api validation start');
    for (const t of tokens) {
      try {
        const headers = JSON.parse(
          cryptoService.decrypt({ encrypted_value: t.headers, iv: t.iv, auth_tag: t.auth_tag }),
        ) as Record<string, string>;
        const res = await proxyApiClient.getMe(headers);
        if (!res.ok) {
          log.warn({ id: t.id, error: res.error }, '/auth/me unreachable — validity unchanged');
          continue;
        }
        const valid = res.status !== 401 && res.status !== 403;
        await this.markValidity(t.id, valid);
        log.info({ id: t.id, status: res.status, valid }, 'proxy_api token checked');
      } catch (err) {
        log.error({ err, id: t.id }, 'proxy_api token validation failed');
      }
    }
  }

  private async markValidity(id: string, valid: boolean): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=$1, last_checked_at=now(), updated_at=now() WHERE id=$2`,
      [valid, id],
    );
  }
}

export const proxyApiTokenValidator = new ProxyApiTokenValidator();
