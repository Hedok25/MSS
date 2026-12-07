/**
 * ProxyApiTokenValidator — per-user ProxyAPI token validation.
 *
 * For every active user, runs the two-step algorithm against the ProxyAPI. All
 * request shape (URL, endpoint paths, auth header) comes from the `external_apis`
 * catalog via ExternalApiRepository — this module only supplies the runtime
 * secret (the bearer token or the email/password) and reads the scope→access_type
 * map from `settings.proxy_api` (proxy-specific business logic).
 *
 *  Step 4.1 — a token labeled `oAuth<userId>` already exists (the cached
 *  access token for that user). Call GET /auth/me with the token.
 *    • 200 → token valid. Decode the JWT payload (no signature verification),
 *      refresh access_branch = role, access_type = scope→tier (config map),
 *      expires_at = exp. Update the row atomically.
 *    • 401 → mark invalid.
 *    • other 4xx / 5xx / network → log structured, leave validity unchanged.
 *
 *  Step 4.2 — no `oAuth<userId>` token yet. Find the user's "email token" (a
 *  proxy_api token whose label is NOT `oAuth##` and whose stored email matches
 *  the user's email). Call POST /auth/login with { email, password } from that
 *  token's encrypted creds.
 *    • 200 → obtain access_token, decode JWT, create a NEW proxy_api token
 *      labeled `oAuth<userId>` with branch/access_type/expires_at, and mark the
 *      email-token valid — in one DB transaction.
 *    • 401 → mark the email-token invalid.
 *    • other → log, leave validity unchanged.
 *
 * Security: passwords/tokens are never logged (pino redacts them + safeBody()
 * strips access_token/token from logged response bodies). DB writes are
 * transactional. Errors are logged structured with context (userId, tokenId,
 * endpoint, status) but no secrets.
 */
import jwt from 'jsonwebtoken';
import { postgres } from '../database/PostgresManager.js';
import { cryptoService } from './CryptoService.js';
import { appConfigService, type ProxyApiConfig } from '../config/AppConfigService.js';
import { externalApiRepository, type ExternalApiSpec } from '../core/external/ExternalApiRepository.js';
import { proxyApiClient, type ProxyApiResult } from '../api/proxyapi/ProxyApiClient.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('ProxyApiTokenValidator');

/** A proxy_api token label `oAuth<id>` identifies the cached token for user <id>. */
const OAUTH_LABEL_RE = /^oAuth(\d+)$/;

interface TokenBlob {
  id: string;
  label: string;
  encrypted_value: string;
  iv: string;
  auth_tag: string;
  creds?: Record<string, string>; // only set for email-tokens (decrypted once)
}

class ProxyApiTokenValidator {
  /** Cron entry: validate proxy_api tokens for every active user. */
  async checkAllUsers(): Promise<void> {
    const spec = await externalApiRepository.getSpec('proxy_api');
    if (!spec) {
      log.warn('proxy_api not configured (external_apis row missing) — skip validation');
      return;
    }
    // scope→access_type mapping is proxy-specific business logic, kept in settings.
    const cfg = await appConfigService.getProxyApiConfig();

    const users = await postgres.many<{ id: string; email: string }>(
      'SELECT id::text, email FROM users WHERE is_active = true ORDER BY id',
    );
    if (users.length === 0) return;

    const tokens = await postgres.many<{
      id: string; label: string; encrypted_value: string; iv: string; auth_tag: string;
    }>(
      `SELECT id, label, encrypted_value, iv, auth_tag FROM mp_tokens
       WHERE kind = 'proxy_api' AND is_temporary = false`,
    );
    if (tokens.length === 0) {
      log.info({ users: users.length }, 'no proxy_api tokens — nothing to validate');
      return;
    }

    // Index tokens once: oAuth## tokens by userId, email-tokens by creds.email.
    const oauthByUserId = new Map<string, TokenBlob>();
    const emailByEmail = new Map<string, TokenBlob>();
    for (const t of tokens) {
      const m = t.label.match(OAUTH_LABEL_RE);
      if (m && m[1]) {
        oauthByUserId.set(m[1], { ...t });
      } else {
        try {
          const creds = JSON.parse(cryptoService.decrypt(t)) as Record<string, string>;
          if (creds.email) emailByEmail.set(creds.email.toLowerCase(), { ...t, creds });
        } catch (err) {
          log.error({ err, id: t.id }, 'failed to decrypt proxy_api email-token');
        }
      }
    }

    log.info(
      { users: users.length, oauth: oauthByUserId.size, email: emailByEmail.size },
      'proxy_api validation start',
    );
    for (const u of users) {
      try {
        const oauthToken = oauthByUserId.get(u.id);
        if (oauthToken) {
          await this.step41(oauthToken, spec, cfg);
          continue;
        }
        const emailToken = emailByEmail.get(u.email.toLowerCase());
        if (emailToken) {
          await this.step42(emailToken, u.id, spec, cfg);
          continue;
        }
        log.debug({ userId: u.id }, 'no proxy_api token for user — skip');
      } catch (err) {
        log.error({ err, userId: u.id }, 'proxy_api validation failed for user');
      }
    }
  }

  /** Step 4.1: oAuth## token exists → GET /auth/me, refresh metadata. */
  private async step41(token: TokenBlob, spec: ExternalApiSpec, cfg: ProxyApiConfig): Promise<void> {
    let creds: Record<string, string>;
    try {
      creds = JSON.parse(cryptoService.decrypt(token)) as Record<string, string>;
    } catch (err) {
      log.error({ err, id: token.id }, 'decrypt failed — mark invalid');
      await this.markValidity(token.id, false);
      return;
    }
    const tokenValue = creds.token ?? creds.access_token;
    if (!tokenValue) {
      log.warn({ id: token.id }, 'oAuth token has no token value — mark invalid');
      await this.markValidity(token.id, false);
      return;
    }

    const res = await proxyApiClient.getMe(tokenValue);
    const ctx = { id: token.id, label: token.label, endpoint: spec.endpoints.get('auth_me')?.path ?? 'auth_me' };

    if (!res.ok) {
      log.warn({ ...ctx, error: res.error }, '/auth/me unreachable — validity unchanged');
      return;
    }
    if (res.status === 401) {
      await this.markValidity(token.id, false);
      log.info(ctx, 'proxy_api token invalid (401)');
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      log.warn({ ...ctx, status: res.status, body: safeBody(res.body, res.bodyText) }, '/auth/me non-OK — validity unchanged');
      return;
    }

    // 200 — valid. Decode JWT payload (no signature verification) + refresh metadata.
    const me = asObj(res.body);
    const payload = decodeJwtPayload(tokenValue);
    const branch = strOr(me.role) ?? strOr(payload.role) ?? null; // /auth/me first, JWT fallback
    const scope = arrayOr(me.scope) ?? arrayOr(payload.scope) ?? [];
    const accessType = scopeToAccessType(scope, cfg);
    const expiresAt = expFromPayload(payload);
    await this.updateMeta(token.id, { isValid: true, branch, accessType, expiresAt });
    log.info({ ...ctx, branch, accessType, expiresAt }, 'proxy_api token valid — metadata refreshed');
  }

  /** Step 4.2: no oAuth## token → login with the user's email-token, create oAuth##. */
  private async step42(emailToken: TokenBlob, userId: string, spec: ExternalApiSpec, cfg: ProxyApiConfig): Promise<void> {
    const creds = emailToken.creds;
    if (!creds || !creds.email || !creds.password) {
      log.warn({ id: emailToken.id }, 'email-token missing email/password — mark invalid');
      await this.markValidity(emailToken.id, false);
      return;
    }

    const res = await proxyApiClient.login(creds.email, creds.password);
    const ctx = { id: emailToken.id, label: emailToken.label, endpoint: spec.endpoints.get('auth_login')?.path ?? 'auth_login', userId };

    if (!res.ok) {
      log.warn({ ...ctx, error: res.error }, '/auth/login unreachable — validity unchanged');
      return;
    }
    if (res.status === 401) {
      await this.markValidity(emailToken.id, false);
      log.info(ctx, 'proxy_api email-token invalid (401)');
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      log.warn({ ...ctx, status: res.status, body: safeBody(res.body, res.bodyText) }, '/auth/login non-OK — validity unchanged');
      return;
    }

    // 200 — obtain access_token, decode JWT, upsert the oAuth## token transactionally.
    const data = asObj(res.body);
    const accessToken = strOr(data.access_token) ?? strOr(data.token);
    if (!accessToken) {
      log.warn(ctx, '/auth/login returned no access_token — skip');
      return;
    }
    const payload = decodeJwtPayload(accessToken);
    const branch = strOr(payload.role) ?? strOr(data.role) ?? null;
    const scope = arrayOr(payload.scope) ?? arrayOr(data.scope) ?? [];
    const accessType = scopeToAccessType(scope, cfg);
    const expiresAt = expFromPayload(payload) ?? expFromExpiresIn(data.expires_in);
    const label = `oAuth${userId}`;
    const userIdNum = Number(userId);

    await postgres.transaction(async (client) => {
      // 1. Upsert the oAuth## token (update if a row for this user already exists).
      const blob = cryptoService.encrypt(JSON.stringify({ token: accessToken }));
      const updated = await client.query<{ id: string }>(
        `UPDATE mp_tokens
           SET encrypted_value=$1, iv=$2, auth_tag=$3, access_branch=$4, access_type=$5,
               expires_at=$6, is_valid=true, last_checked_at=now(), updated_at=now()
         WHERE kind='proxy_api' AND label=$7 RETURNING id`,
        [blob.encrypted_value, blob.iv, blob.auth_tag, branch, accessType, expiresAt, label],
      );
      if (!updated.rows?.length) {
        await client.query(
          `INSERT INTO mp_tokens
             (kind, connector_id, label, access_branch, access_type,
              encrypted_value, iv, auth_tag, expires_at, is_valid, is_temporary, updated_by)
           VALUES ('proxy_api', NULL, $1, $2, $3, $4, $5, $6, $7, true, false, $8)`,
          [label, branch, accessType, blob.encrypted_value, blob.iv, blob.auth_tag, expiresAt,
           Number.isFinite(userIdNum) ? userIdNum : null],
        );
      }
      // 2. Mark the email-token valid (its creds log in successfully).
      await client.query(
        `UPDATE mp_tokens SET is_valid=true, last_checked_at=now(), updated_at=now() WHERE id=$1`,
        [emailToken.id],
      );
    });
    log.info({ ...ctx, label, branch, accessType, expiresAt }, 'proxy_api oAuth token created + email-token validated');
  }

  private async markValidity(id: string, valid: boolean): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=$1, last_checked_at=now(), updated_at=now() WHERE id=$2`,
      [valid, id],
    );
  }

  private async updateMeta(
    id: string,
    meta: { isValid: boolean; branch: string | null; accessType: string | null; expiresAt: Date | null },
  ): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=$1, access_branch=$2, access_type=$3, expires_at=$4,
          last_checked_at=now(), updated_at=now() WHERE id=$5`,
      [meta.isValid, meta.branch, meta.accessType, meta.expiresAt, id],
    );
  }
}

// ---- JWT payload decode (NO signature verification — payload only) ----
function decodeJwtPayload(token: string): Record<string, unknown> {
  try {
    const decoded = jwt.decode(token);
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      return decoded as Record<string, unknown>;
    }
    return {};
  } catch (err) {
    log.warn({ err }, 'jwt decode failed');
    return {};
  }
}

function expFromPayload(payload: Record<string, unknown>): Date | null {
  const exp = payload.exp;
  if (typeof exp === 'number' && Number.isFinite(exp)) {
    const d = new Date(exp * 1000); // Unix seconds → ms
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}
function expFromExpiresIn(expiresIn: unknown): Date | null {
  const secs = Number(expiresIn);
  return Number.isFinite(secs) ? new Date(Date.now() + secs * 1000) : null;
}

// ---- scope → access_type (config-driven; write ⇒ read-write per UI options) ----
function scopeToAccessType(scope: string[], cfg: ProxyApiConfig): string {
  const hasRead = scope.includes(cfg.scope_access_map.read_scope);
  const hasWrite = scope.includes(cfg.scope_access_map.write_scope);
  if (hasWrite) return cfg.scope_access_map.read_write_tier;
  if (hasRead) return cfg.scope_access_map.read_tier;
  return cfg.scope_access_map.none_tier;
}

// ---- safe coercion + secret-free logging helpers ----
function strOr(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}
function arrayOr(v: unknown): string[] | null {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;
}
function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
/** Strip access_token/token/password from a response body before logging. */
function safeBody(body: unknown, bodyText: string): unknown {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const sanitized: Record<string, unknown> = { ...(body as Record<string, unknown>) };
    delete sanitized.access_token;
    delete sanitized.token;
    delete sanitized.password;
    return sanitized;
  }
  return bodyText ? bodyText.slice(0, 500) : null;
}

export const proxyApiTokenValidator = new ProxyApiTokenValidator();
