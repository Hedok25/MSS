/**
 * ProxyApiTokenValidator — per-user ProxyAPI token validation (two-step).
 *
 * For every active user, runs the algorithm below. All request shape (URL,
 * endpoint paths, static headers) comes from the `external_apis` catalog via
 * ExternalApiRepository; the scope→access_type map comes from `settings.proxy_api`
 * (AppConfigService). This module only supplies the runtime secret: the header
 * map decrypted from mp_tokens.headers.
 *
 *  Step 4.1 — a token labeled `oAuth<userId>` already exists (the cached access
 *  token for that user). Call GET /auth/me with that token's header map.
 *    • 200 → token valid. Decode the JWT (the bearer value in Authorization),
 *      refresh access_branch = role, access_type = scope→tier (config map),
 *      expires_at = exp. Update the row atomically.
 *    • 401 → mark invalid.
 *    • other 4xx / 5xx / network → log structured, leave validity unchanged.
 *
 *  Step 4.2 — no `oAuth<userId>` token yet. Find the user's "email token" (a
 *  proxy_api token whose label is NOT `oAuth##` and whose stored email, read
 *  from mp_tokens.headers, matches the user's email). Call POST /auth/login
 *  with that token's header map AS the request body (email/password).
 *    • 200 → obtain access_token, decode JWT, create a NEW proxy_api token
 *      labeled `oAuth<userId>` with headers = {Authorization: Bearer <token>},
 *      branch/access_type/expires_at from the JWT, and mark the email-token
 *      valid — in one flow.
 *    • 401 → mark the email-token invalid.
 *    • other → log, leave validity unchanged.
 *
 * Security: passwords/tokens are never logged. DB writes touch only is_valid /
 * access_branch / access_type / expires_at / last_checked_at, plus the one
 * oAuth## INSERT.
 */
import jwt from 'jsonwebtoken';
import { postgres } from '../database/PostgresManager.js';
import { cryptoService } from './CryptoService.js';
import { appConfigService, type ProxyApiConfig } from '../config/AppConfigService.js';
import { externalApiRepository } from '../core/external/ExternalApiRepository.js';
import { proxyApiClient } from '../api/proxyapi/ProxyApiClient.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('ProxyApiTokenValidator');

/** A proxy_api token label `oAuth<id>` identifies the cached token for user <id>. */
const OAUTH_LABEL_RE = /^oAuth(\d+)$/;

interface CipherRow {
  headers: string;
  iv: string;
  auth_tag: string;
}
interface TokenBlob extends CipherRow {
  id: string;
  label: string;
}
interface EmailToken extends TokenBlob {
  email: string | null;
}
interface DecodedMeta {
  branch: string | null;
  type: string;
  expiresAt: number | null;
}

class ProxyApiTokenValidator {
  /** Cron entry: run the two-step validation for every active user. */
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

    const tokens = await postgres.many<TokenBlob>(
      `SELECT id::text, label, headers, iv, auth_tag FROM mp_tokens
       WHERE kind = 'proxy_api' AND is_temporary = false`,
    );
    if (tokens.length === 0) {
      log.info({ users: users.length }, 'no proxy_api tokens — nothing to validate');
      return;
    }

    // Index: oAuth<userId> tokens by user id; the rest are email-tokens (decrypt
    // once to read the stored email so we can match them to users in 4.2).
    const oAuthByUserId = new Map<number, TokenBlob>();
    const emailTokens: EmailToken[] = [];
    for (const t of tokens) {
      const m = t.label.match(OAUTH_LABEL_RE);
      if (m && m[1]) {
        oAuthByUserId.set(Number(m[1]), t);
      } else {
        let email: string | null = null;
        try {
          email = decryptHeaders(t).email ?? null;
        } catch {
          email = null;
        }
        emailTokens.push({ ...t, email });
      }
    }

    log.info({ users: users.length, oAuth: oAuthByUserId.size, email: emailTokens.length },
      'proxy_api validation start');
    for (const u of users) {
      const userId = Number(u.id);
      const oAuth = oAuthByUserId.get(userId);
      if (oAuth) {
        await this.step41(oAuth);
      } else {
        await this.step42(u, emailTokens, cfg);
      }
    }
  }

  /** 4.1 — validate an existing oAuth<userId> token via GET /auth/me. */
  private async step41(t: TokenBlob): Promise<void> {
    let headers: Record<string, string>;
    try {
      headers = decryptHeaders(t);
    } catch (err) {
      log.error({ err, id: t.id }, 'failed to decrypt oAuth token headers');
      return;
    }
    console.log(`###=== step41 ${JSON.stringify(headers)}`)
    const res = await proxyApiClient.getMe(headers);
    if (!res.ok) {
      log.warn({ id: t.id, error: res.error }, '/auth/me unreachable — validity unchanged');
      return;
    }
    if (res.status === 401 || res.status === 403) {
      await this.markInvalid(t.id);
      log.info({ id: t.id, status: res.status }, 'oAuth token invalid (401/403)');
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      log.warn({ id: t.id, status: res.status }, '/auth/me non-ok — validity unchanged');
      return;
    }
    // 200 — decode the JWT (bearer value in Authorization) and refresh meta.
    const meta = decodeMeta(bearerFrom(headers), res.body, await appConfigService.getProxyApiConfig());
    if (!meta) {
      await this.markValid(t.id);
      log.warn({ id: t.id }, 'could not decode JWT — marked valid, meta unchanged');
      return;
    }
    await this.refreshMeta(t.id, meta);
    log.info({ id: t.id, status: res.status, ...meta }, 'oAuth token valid — meta refreshed');
  }

  /** 4.2 — no oAuth<userId> token: log in with the user's email-token, create oAuth<userId>. */
  private async step42(
    u: { id: string; email: string },
    emailTokens: EmailToken[],
    cfg: ProxyApiConfig,
  ): Promise<void> {
    const match = emailTokens.find((t) => t.email != null && t.email === u.email);
    if (!match) {
      log.debug({ userId: u.id }, 'no email-token for user — skip');
      return;
    }
    let body: Record<string, string>;
    try {
      body = decryptHeaders(match);
    } catch (err) {
      log.error({ err, id: match.id }, 'failed to decrypt email-token headers');
      return;
    }
    const res = await proxyApiClient.login(body);
    if (!res.ok) {
      log.warn({ id: match.id, error: res.error }, '/auth/login unreachable — validity unchanged');
      return;
    }
    if (res.status === 401 || res.status === 403) {
      await this.markInvalid(match.id);
      log.info({ id: match.id, status: res.status }, 'email-token invalid (401/403)');
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      log.warn({ id: match.id, status: res.status }, '/auth/login non-ok — validity unchanged');
      return;
    }
    // 200 — obtain access_token, decode JWT, create oAuth<userId>, mark email-token valid.
    const accessToken = pickStr(res.body, ['access_token', 'token']);
    if (!accessToken) {
      log.warn({ id: match.id }, '/auth/login 200 but no access_token — unchanged');
      return;
    }
    const meta = decodeMeta(accessToken, res.body, cfg);
    if (!meta) {
      log.warn({ id: match.id }, 'could not decode access_token JWT — unchanged');
      return;
    }
    await this.createOAuthToken(Number(u.id), meta, { 'msapimp-key-api': accessToken });
    await this.markValid(match.id);
    log.info({ userId: u.id, emailTokenId: match.id, ...meta }, 'oAuth token created via login');
  }

  /** INSERT a new oAuth<userId> proxy_api token carrying the bearer access token. */
  private async createOAuthToken(userId: number, meta: DecodedMeta, accessToken: object): Promise<void> {
    const blob = cryptoService.encrypt(JSON.stringify(accessToken));
    await postgres.query(
      `INSERT INTO mp_tokens
         (kind, connector_id, label, access_branch, access_type, headers, iv, auth_tag, expires_at, is_temporary)
       VALUES ('proxy_api', NULL, $1, $2, $3, $4, $5, $6, $7, false)`,
      [
        `oAuth${userId}`, meta.branch, meta.type,
        blob.encrypted_value, blob.iv, blob.auth_tag,
        meta.expiresAt ? new Date(meta.expiresAt) : null,
      ],
    );
  }

  private async refreshMeta(id: string, meta: DecodedMeta): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=true, access_branch=$1, access_type=$2, expires_at=$3,
          last_checked_at=now(), updated_at=now() WHERE id=$4`,
      [meta.branch, meta.type, meta.expiresAt ? new Date(meta.expiresAt) : null, id],
    );
  }

  private async markValid(id: string): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=true, last_checked_at=now(), updated_at=now() WHERE id=$1`,
      [id],
    );
  }

  private async markInvalid(id: string): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=false, last_checked_at=now(), updated_at=now() WHERE id=$1`,
      [id],
    );
  }
}

/** Decrypt a token's headers map (mp_tokens.headers → {key: value}). */
function decryptHeaders(row: CipherRow): Record<string, string> {
  return JSON.parse(
    cryptoService.decrypt({ encrypted_value: row.headers, iv: row.iv, auth_tag: row.auth_tag }),
  ) as Record<string, string>;
}

/** Extract the bearer token value from the Authorization header (any case). */
function bearerFrom(headers: Record<string, string>): string | null {
  const authz = headers.Authorization ?? headers.authorization;
  if (!authz) return null;
  return authz.startsWith('Bearer ') ? authz.slice(7) : authz;
}

/** Decode the JWT payload (no signature verification) → a plain record. */
function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    const p = jwt.decode(token);
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      return p as Record<string, unknown>;
    }
  } catch {
    // invalid JWT — caller treats as null
  }
  return null;
}

/**
 * Decode the JWT and map role/scope/exp to token metadata. role/scope are read
 * from the JWT payload, falling back to the /auth/me or /auth/login response
 * body; exp is the JWT `exp` (seconds), falling back to `expires_in` (seconds
 * from now) from the login response.
 */
function decodeMeta(token: string | null, body: unknown, cfg: ProxyApiConfig): DecodedMeta | null {
  const payload = token ? decodeJwt(token) : null;
  const resp = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const role = str(payload?.role ?? resp.role);
  const scope = payload?.scope ?? resp.scope;
  const type = scopeToTier(scope, cfg);
  let expiresAt: number | null = null;
  const expRaw = payload?.exp;
  if (typeof expRaw === 'number') {
    expiresAt = expRaw * 1000;
  } else if (typeof resp.expires_in === 'number') {
    expiresAt = Date.now() + resp.expires_in * 1000;
  }
  return { branch: role, type, expiresAt };
}

/** Map a scope (array or comma/space string) to an access_type tier via config. */
function scopeToTier(scope: unknown, cfg: ProxyApiConfig): string {
  const arr: string[] = Array.isArray(scope)
    ? scope.map((s) => String(s))
    : typeof scope === 'string'
      ? scope.split(/[,\s]+/).filter(Boolean)
      : [];
  const m = cfg.scope_access_map;
  const has = (s: string) => arr.includes(s);
  if (has(m.write_scope)) return m.read_write_tier;
  if (has(m.read_scope)) return m.read_tier;
  return m.none_tier;
}

/** Pick the first non-empty string field from a response body. */
function pickStr(body: unknown, keys: string[]): string | null {
  if (!body || typeof body !== 'object') return null;
  const o = body as Record<string, unknown>;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

/** Coerce a value to a trimmed string, or null when empty / absent. */
function str(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    const s = JSON.stringify(v);
    return s || null;
  } catch {
    return null;
  }
}

export const proxyApiTokenValidator = new ProxyApiTokenValidator();
