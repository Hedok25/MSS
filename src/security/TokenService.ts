/**
 * TokenService — unified token storage for every marketplace / proxyAPI token.
 *
 * The token row stores an encrypted JSON map of HTTP HEADERS (header_key →
 * header_value) in the `headers` column (renamed from `encrypted_value`): the
 * user enters the exact request headers in the admin UI, they are AES-256-GCM
 * encrypted at rest, and at request time the adapter decrypts the map and sends
 * the headers verbatim. There is NO per-kind credential→header mapping in code
 * (the old {email,password}→login→token and {client_id,api_key}→header flows
 * are gone — the user provides the final headers directly).
 *
 * Metadata (kind, branch, type, expiry, is_valid) stays plaintext so the UI +
 * cron can filter/sort without decrypting. iv/auth_tag accompany `headers`
 * (same cipher scheme as encrypted_secrets / gsheets_service_accounts).
 *
 * Responsibilities:
 *  - CRUD (create/update/delete) with encryption — used by the admin routes.
 *  - `getActiveHeaders(connectorId, branch?)` — first valid, non-expired token's
 *    decrypted header map; used by the adapters (with env fallback).
 *  - `checkAllValidity()` — cron entry: proxy_api tokens via the dedicated
 *    validator; wb/ozon/yandex tokens via a direct MP API probe with the stored
 *    headers (401/403 ⇒ invalid).
 */
import axios from 'axios';
import { postgres } from '../database/PostgresManager.js';
import { cryptoService } from './CryptoService.js';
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
  /** Plaintext HTTP headers (header_key → header_value) — encrypted before storage. */
  headers: Record<string, string>;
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

/** Row shape carrying the cipher material (the `headers` column holds ciphertext). */
interface CipherRow {
  headers: string;
  iv: string;
  auth_tag: string;
}

/**
 * Decrypt a token's headers map. CryptoService.CipherBlob names the ciphertext
 * field `encrypted_value` (shared with encrypted_secrets / gsheets); we adapt
 * the `headers` column to that shape here so CryptoService stays generic.
 */
function decryptHeaders(row: CipherRow): Record<string, string> {
  return JSON.parse(
    cryptoService.decrypt({ encrypted_value: row.headers, iv: row.iv, auth_tag: row.auth_tag }),
  ) as Record<string, string>;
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

  /** Decrypt a token's headers map by id (for adapter / cron use). */
  async getDecrypted(id: string): Promise<Record<string, string> | null> {
    const row = await postgres.one<CipherRow>(
      'SELECT headers, iv, auth_tag FROM mp_tokens WHERE id = $1',
      [id],
    );
    if (!row) return null;
    return decryptHeaders(row);
  }

  /**
   * Metadata + decrypted headers for one token (admin edit modal — shows the
   * previously entered key/value rows). Returns an empty headers map when
   * decryption fails (corrupt row) so the UI still opens.
   */
  async getDetail(id: string): Promise<(TokenMeta & { headers: Record<string, string> }) | null> {
    const row = await postgres.one<TokenRow & CipherRow>(
      'SELECT * FROM mp_tokens WHERE id = $1',
      [id],
    );
    if (!row) return null;
    let headers: Record<string, string> = {};
    try {
      headers = decryptHeaders(row);
    } catch (err) {
      log.warn({ err, id }, 'failed to decrypt headers for detail view');
    }
    return { ...toMeta(row), headers };
  }

  async create(input: TokenInput, updatedBy?: string): Promise<TokenMeta> {
    const blob = cryptoService.encrypt(JSON.stringify(input.headers));
    const row = await postgres.one<TokenRow>(
      `INSERT INTO mp_tokens
         (kind, connector_id, label, access_branch, access_type,
          headers, iv, auth_tag, expires_at, is_temporary, updated_by)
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
    if (input.headers) {
      const blob = cryptoService.encrypt(JSON.stringify(input.headers));
      push('headers', blob.encrypted_value);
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
   * First valid, non-expired, non-temporary token's decrypted HEADER map for a
   * connector. Prefers an exact `access_branch` match, falls back to any branch.
   * Returns null when no usable token is stored (caller falls back to env).
   */
  async getActiveHeaders(connectorId: string, branch?: string): Promise<Record<string, string> | null> {
    const base = `connector_id = $1 AND is_valid = true AND is_temporary = false
                  AND (expires_at IS NULL OR expires_at > now())`;
    let row: CipherRow | null = null;
    if (branch) {
      row = await postgres.one<CipherRow>(
        `SELECT headers, iv, auth_tag FROM mp_tokens
         WHERE ${base} AND access_branch = $2 ORDER BY created_at LIMIT 1`,
        [connectorId, branch],
      );
    }
    if (!row) {
      row = await postgres.one<CipherRow>(
        `SELECT headers, iv, auth_tag FROM mp_tokens
         WHERE ${base} ORDER BY created_at LIMIT 1`,
        [connectorId],
      );
    }
    if (!row) return null;
    return decryptHeaders(row);
  }

  /** Cron entry: validate every non-temporary token against its MP API. */
  async checkAllValidity(): Promise<void> {
    const rows = await postgres.many<{ id: string; kind: TokenKind } & CipherRow>(
      'SELECT id, kind, headers, iv, auth_tag FROM mp_tokens WHERE is_temporary = false',
    );
    log.info({ count: rows.length }, 'token validity check start');
    if (rows.length === 0) return;
    // ProxyAPI tokens are validated by the dedicated validator (GET /auth/me
    // with the stored headers). It reads the proxy_api spec from external_apis.
    await proxyApiTokenValidator.checkAllUsers();
    // Marketplace tokens (wb/ozon/yandex) — call each MP's API with the stored
    // headers; 401/403 ⇒ invalid, anything else ⇒ valid (5xx = MP outage).
    for (const r of rows) {
      if (r.kind === 'proxy_api') continue; // handled above
      try {
        const headers = decryptHeaders(r);
        const valid = (await this.validateOne(r.kind, headers)).valid;
        await this.markValidity(r.id, valid);
        log.info({ id: r.id, kind: r.kind, valid }, 'token checked');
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

  /**
   * Call the MP's API with the stored headers; 401/403 ⇒ invalid, anything else
   * ⇒ valid (a 5xx is an MP outage, not an invalid token). Returns invalid when
   * the header map is missing the auth header the MP needs.
   */
  private async validateOne(kind: TokenKind, headers: Record<string, string>): Promise<{ valid: boolean }> {
    const cfg = { timeout: 15_000, validateStatus: () => true } as const;
    switch (kind) {
      case 'wb':
      case 'wb_temp': {
        if (!hasAuth(headers)) return { valid: false };
        const r = await axios.get('https://statistics-api.wildberries.ru/api/v1/supplier/orders', {
          ...cfg, headers, params: { dateFrom: '2000-01-01' },
        });
        return { valid: r.status !== 401 && r.status !== 403 };
      }
      case 'ozon':
      case 'ozon_temp': {
        if (!headers['Client-Id'] || !headers['Api-Key']) return { valid: false };
        const r = await axios.post('https://api-seller.ozon.ru/v1/me', {}, { ...cfg, headers });
        return { valid: r.status !== 401 && r.status !== 403 };
      }
      case 'yandex':
      case 'yandex_temp': {
        if (!hasAuth(headers)) return { valid: false };
        const r = await axios.get('https://api.partner.market.yandex.ru/v2/campaigns', {
          ...cfg, headers,
        });
        return { valid: r.status !== 401 && r.status !== 403 };
      }
      default:
        return { valid: false };
    }
  }
}

/** True when the header map carries a bearer-style auth header (any case). */
function hasAuth(headers: Record<string, string>): boolean {
  return Boolean(headers.Authorization || headers.authorization);
}

export const tokenService = new TokenService();
