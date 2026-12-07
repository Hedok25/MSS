/**
 * TokenService — unified token storage + lifecycle for every marketplace /
 * proxyAPI token. All tokens live in the `mp_tokens` table (migration 010):
 * the credential payload is AES-256-GCM encrypted; metadata (kind, branch,
 * type, expiry, is_valid) stays plaintext so the UI + cron can query it.
 *
 * Responsibilities:
 *  - CRUD (create/update/delete) with encryption — used by the admin routes.
 *  - `getActiveCreds(connectorId, branch?)` — the first valid, non-expired
 *    token's decrypted payload, used by the adapters (with env fallback).
 *  - `ensureProxyApiToken()` — login with stored {email, password} when the
 *    proxyAPI token is missing/expired, store the obtained token back.
 *  - `checkAllValidity()` — cron entry: calls each MP's API with the token,
 *    flips is_valid on 401/403, stamps last_checked_at.
 *
 * Visibility: only OWNER/ADMIN/DIRECTOR reach the admin routes; temporary
 * tokens (is_temporary) are excluded from `list()` so they never reach the UI.
 */
import axios from 'axios';
import { postgres } from '../database/PostgresManager.js';
import { cryptoService } from './CryptoService.js';
import { config } from '../config/index.js';
import { moduleLogger } from '../core/logger/index.js';
import { proxyApiTokenValidator } from './ProxyApiTokenValidator.js';

const log = moduleLogger('TokenService');

export type TokenKind =
  | 'proxy_api' | 'wb' | 'ozon' | 'yandex'
  | 'wb_temp' | 'ozon_temp' | 'yandex_temp';

export interface TokenMeta {
  id: string;
  kind: TokenKind;
  connector_id: string | null;
  label: string;
  access_branch: string | null;
  access_type: string | null;
  expires_at: string | null;
  is_valid: boolean;
  last_checked_at: string | null;
  is_temporary: boolean;
  updated_at: string;
  updated_by: string | null;
}

export interface TokenInput {
  kind: TokenKind;
  connector_id?: string | null;
  label: string;
  access_branch?: string | null;
  access_type?: string | null;
  expires_at?: string | null;
  /** Plaintext credential payload — encrypted before storage. */
  credentials: Record<string, string>;
  is_temporary?: boolean;
}

interface TokenRow {
  id: string;
  kind: TokenKind;
  connector_id: string | null;
  label: string;
  access_branch: string | null;
  access_type: string | null;
  expires_at: Date | null;
  is_valid: boolean;
  last_checked_at: Date | null;
  is_temporary: boolean;
  created_at: Date;
  updated_at: Date;
  updated_by: string | null;
}

function toMeta(r: TokenRow): TokenMeta {
  return {
    id: r.id,
    kind: r.kind,
    connector_id: r.connector_id,
    label: r.label,
    access_branch: r.access_branch,
    access_type: r.access_type,
    expires_at: r.expires_at ? r.expires_at.toISOString() : null,
    last_checked_at: r.last_checked_at ? r.last_checked_at.toISOString() : null,
    is_valid: r.is_valid,
    is_temporary: r.is_temporary,
    updated_at: r.updated_at.toISOString(),
    updated_by: r.updated_by,
  };
}

class TokenService {
  /** List token metadata. Temporary tokens excluded unless includeTemporary. */
  async list(includeTemporary = false): Promise<TokenMeta[]> {
    const where = includeTemporary ? '' : 'WHERE is_temporary = false';
    const rows = await postgres.many<TokenRow>(
      `SELECT * FROM mp_tokens ${where} ORDER BY kind, label`,
    );
    return rows.map(toMeta);
  }

  async getMeta(id: string): Promise<TokenMeta | null> {
    const row = await postgres.one<TokenRow>('SELECT * FROM mp_tokens WHERE id = $1', [id]);
    return row ? toMeta(row) : null;
  }

  /** Decrypt a token's credential payload by id (for adapter / cron use). */
  async getDecrypted(id: string): Promise<Record<string, string> | null> {
    const row = await postgres.one<{ encrypted_value: string; iv: string; auth_tag: string }>(
      'SELECT encrypted_value, iv, auth_tag FROM mp_tokens WHERE id = $1',
      [id],
    );
    if (!row) return null;
    return JSON.parse(cryptoService.decrypt(row)) as Record<string, string>;
  }

  async create(input: TokenInput, updatedBy?: string): Promise<TokenMeta> {
    const blob = cryptoService.encrypt(JSON.stringify(input.credentials));
    const row = await postgres.one<TokenRow>(
      `INSERT INTO mp_tokens
         (kind, connector_id, label, access_branch, access_type,
          encrypted_value, iv, auth_tag, expires_at, is_temporary, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        input.kind, input.connector_id ?? null, input.label,
        input.access_branch ?? null, input.access_type ?? null,
        blob.encrypted_value, blob.iv, blob.auth_tag,
        input.expires_at ?? null, input.is_temporary ?? false, updatedBy ?? null,
      ],
    );
    log.info({ id: row!.id, kind: row!.kind }, 'token created');
    return toMeta(row!);
  }

  async update(id: string, input: Partial<TokenInput>, updatedBy?: string): Promise<TokenMeta | null> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    let i = 1;
    const push = (col: string, v: unknown): void => {
      sets.push(`${col} = $${i}`);
      vals.push(v);
      i++;
    };
    if (input.kind !== undefined) push('kind', input.kind);
    if (input.connector_id !== undefined) push('connector_id', input.connector_id ?? null);
    if (input.label !== undefined) push('label', input.label);
    if (input.access_branch !== undefined) push('access_branch', input.access_branch ?? null);
    if (input.access_type !== undefined) push('access_type', input.access_type ?? null);
    if (input.expires_at !== undefined) push('expires_at', input.expires_at ?? null);
    if (input.is_temporary !== undefined) push('is_temporary', input.is_temporary);
    if (input.credentials) {
      const blob = cryptoService.encrypt(JSON.stringify(input.credentials));
      push('encrypted_value', blob.encrypted_value);
      push('iv', blob.iv);
      push('auth_tag', blob.auth_tag);
    }
    push('updated_by', updatedBy ?? null);
    push('updated_at', new Date());
    if (sets.length === 0) return this.getMeta(id);
    vals.push(id);
    const row = await postgres.one<TokenRow>(
      `UPDATE mp_tokens SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      vals,
    );
    if (!row) return null;
    log.info({ id: row.id }, 'token updated');
    return toMeta(row);
  }

  async delete(id: string): Promise<void> {
    await postgres.query('DELETE FROM mp_tokens WHERE id = $1', [id]);
    log.info({ id }, 'token deleted');
  }

  /**
   * First valid, non-expired, non-temporary token's decrypted payload for a
   * connector. Prefers an exact `access_branch` match, falls back to any branch.
   * Returns null when no usable token is stored (caller falls back to env).
   */
  async getActiveCreds(connectorId: string, branch?: string): Promise<Record<string, string> | null> {
    const base = `connector_id = $1 AND is_valid = true AND is_temporary = false
                  AND (expires_at IS NULL OR expires_at > now())`;
    let row: { encrypted_value: string; iv: string; auth_tag: string } | null = null;
    if (branch) {
      row = await postgres.one(
        `SELECT encrypted_value, iv, auth_tag FROM mp_tokens
         WHERE ${base} AND access_branch = $2 ORDER BY created_at LIMIT 1`,
        [connectorId, branch],
      );
    }
    if (!row) {
      row = await postgres.one(
        `SELECT encrypted_value, iv, auth_tag FROM mp_tokens
         WHERE ${base} ORDER BY created_at LIMIT 1`,
        [connectorId],
      );
    }
    if (!row) return null;
    return JSON.parse(cryptoService.decrypt(row)) as Record<string, string>;
  }

  /**
   * Ensure a valid proxyAPI token exists. If the stored token is missing or
   * expired, log in with the stored {email, password} and store the obtained
   * token + expiry. Returns the token, or null when no proxy_api row / no
   * PROXY_API_BASE_URL / login failed.
   */
  async ensureProxyApiToken(): Promise<string | null> {
    if (!config.PROXY_API_BASE_URL) return null;
    const row = await postgres.one<{
      id: string; encrypted_value: string; iv: string; auth_tag: string; expires_at: Date | null;
    }>(
      `SELECT id, encrypted_value, iv, auth_tag, expires_at
       FROM mp_tokens WHERE kind = 'proxy_api' ORDER BY created_at LIMIT 1`,
    );
    if (!row) return null;
    const creds = JSON.parse(cryptoService.decrypt(row)) as Record<string, string>;
    const stillValid = creds.token && (!row.expires_at || new Date(row.expires_at) > new Date());
    if (stillValid) return creds.token!;

    if (!creds.email || !creds.password) {
      log.warn({ id: row.id }, 'proxy_api token missing email/password — cannot obtain');
      return null;
    }
    try {
      const res = await axios.post(
        `${config.PROXY_API_BASE_URL}/api/v1/auth/login`,
        { email: creds.email, password: creds.password },
        { timeout: 15_000, validateStatus: () => true },
      );
      if (res.status < 200 || res.status >= 300) {
        log.warn({ status: res.status }, 'proxy_api login failed');
        await this.markValidity(row.id, res.status !== 401);
        return null;
      }
      const data = res.data as Record<string, unknown>;
      const token = (data.token as string) ?? (data.access_token as string) ?? null;
      if (!token) {
        log.warn('proxy_api login returned no token');
        return null;
      }
      const expiresAt = this.parseExpiry(data);
      const blob = cryptoService.encrypt(JSON.stringify({ ...creds, token }));
      await postgres.query(
        `UPDATE mp_tokens
           SET encrypted_value=$1, iv=$2, auth_tag=$3, expires_at=$4,
               is_valid=true, last_checked_at=now(), updated_at=now()
         WHERE id=$5`,
        [blob.encrypted_value, blob.iv, blob.auth_tag, expiresAt, row.id],
      );
      log.info({ id: row.id, expiresAt }, 'proxy_api token obtained + stored');
      return token;
    } catch (err) {
      log.error({ err }, 'proxy_api login error');
      return null;
    }
  }

  /** Cron entry: validate every non-temporary token against its MP API. */
  async checkAllValidity(): Promise<void> {
    const rows = await postgres.many<{
      id: string; kind: TokenKind; encrypted_value: string; iv: string; auth_tag: string;
    }>('SELECT id, kind, encrypted_value, iv, auth_tag FROM mp_tokens WHERE is_temporary = false');
    log.info({ count: rows.length }, 'token validity check start');
    if (rows.length === 0) return;
    // ProxyAPI tokens are validated per active user by the dedicated validator
    // (step 4.1 oAuth## GET /auth/me + step 4.2 email-token POST /auth/login →
    // new oAuth## token). It reads ProxyAPI config from the DB (AppConfigService).
    await proxyApiTokenValidator.checkAllUsers();
    // Marketplace tokens (wb/ozon/yandex) — call each MP's API, 401/403 ⇒ invalid.
    for (const r of rows) {
      if (r.kind === 'proxy_api') continue; // handled above
      try {
        const creds = JSON.parse(cryptoService.decrypt(r)) as Record<string, string>;
        const result = await this.validateOne(r.kind, creds);
        await this.markValidity(r.id, result.valid);
        log.info({ id: r.id, kind: r.kind, valid: result.valid }, 'token checked');
      } catch (err) {
        log.error({ err, id: r.id }, 'token check failed');
      }
    }
  }

  private async markValidity(id: string, valid: boolean): Promise<void> {
    await postgres.query(
      `UPDATE mp_tokens SET is_valid=$1, last_checked_at=now(), updated_at=now() WHERE id=$2`,
      [valid, id],
    );
  }

  /** Call the MP's API with the token; 401/403 ⇒ invalid, anything else ⇒ valid
   * (a 5xx is an MP outage, not an invalid token — we don't false-invalidate). */
  private async validateOne(kind: TokenKind, creds: Record<string, string>): Promise<{ valid: boolean }> {
    const cfg = { timeout: 15_000, validateStatus: () => true } as const;
    switch (kind) {
      case 'proxy_api': {
        if (!config.PROXY_API_BASE_URL || !creds.token) return { valid: false };
        const r = await axios.get(`${config.PROXY_API_BASE_URL}/api/v1/auth/me`, {
          ...cfg, headers: { Authorization: `Bearer ${creds.token}` },
        });
        return { valid: r.status !== 401 && r.status !== 403 };
      }
      case 'wb':
      case 'wb_temp': {
        if (!creds.token) return { valid: false };
        const r = await axios.get('https://statistics-api.wildberries.ru/api/v1/supplier/orders', {
          ...cfg, headers: { Authorization: `Bearer ${creds.token}` },
          params: { dateFrom: '2000-01-01' },
        });
        return { valid: r.status !== 401 && r.status !== 403 };
      }
      case 'ozon':
      case 'ozon_temp': {
        if (creds.api_key && creds.client_id) {
          const r = await axios.post('https://api-seller.ozon.ru/v1/me', {}, {
            ...cfg, headers: { 'Client-Id': creds.client_id, 'Api-Key': creds.api_key },
          });
          return { valid: r.status !== 401 && r.status !== 403 };
        }
        if (creds.client_id && creds.client_secret) {
          const r = await axios.post('https://api-seller.ozon.ru/v1/token', {
            grant_type: 'client_credentials', client_id: creds.client_id, client_secret: creds.client_secret,
          }, cfg);
          return { valid: r.status !== 401 && r.status !== 403 };
        }
        return { valid: false };
      }
      case 'yandex':
      case 'yandex_temp': {
        if (!creds.token) return { valid: false };
        const r = await axios.get('https://api.partner.market.yandex.ru/v2/campaigns', {
          ...cfg, headers: { Authorization: `Bearer ${creds.token}` },
        });
        return { valid: r.status !== 401 && r.status !== 403 };
      }
      default:
        return { valid: false };
    }
  }

  private parseExpiry(data: Record<string, unknown>): Date | null {
    if (data.expires_at) {
      const d = new Date(data.expires_at as string);
      return isNaN(d.getTime()) ? null : d;
    }
    if (data.expires_in) {
      const secs = Number(data.expires_in);
      if (!isNaN(secs)) return new Date(Date.now() + secs * 1000);
    }
    return null;
  }
}

export const tokenService = new TokenService();
