/**
 * AppConfigService — DB-backed runtime configuration provider.
 *
 * ProxyAPI config (URLs, timeout, retries, auth-header shape, scope→access_type
 * mapping) is stored in the `settings` table under key 'proxy_api' (migration
 * 011) so it can be changed at runtime without redeploy. This service reads it,
 * normalises against structural defaults, caches for 60s, and exposes a typed
 * accessor. Business code (ProxyApiClient, ProxyApiTokenValidator) calls
 * `getProxyApiConfig()` and NEVER hardcodes these values.
 *
 * When `external_url` is empty the loader falls back to the PROXY_API_BASE_URL
 * env var (backward compat). `internal_url` defaults to `external_url` when not
 * set — the client prefers `internal_url` for in-network calls.
 */
import { postgres } from '../database/PostgresManager.js';
import { config } from './index.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('AppConfigService');

export interface ProxyApiRetryConfig {
  max_attempts: number; // total attempts including the first
  base_delay_ms: number; // initial exponential-backoff delay
  max_delay_ms: number; // backoff cap
}

export interface ProxyApiScopeAccessMap {
  read_scope: string; // scope string meaning read access, e.g. "proxy:read"
  write_scope: string; // scope string meaning write access, e.g. "proxy:write"
  read_tier: string; // access_type value for read-only
  read_write_tier: string; // access_type value when write is present (write ⇒ read-write)
  none_tier: string; // access_type value when neither scope is present
}

export interface ProxyApiConfig {
  external_url: string;
  internal_url: string;
  timeout_ms: number;
  retries: ProxyApiRetryConfig;
  auth_header_key: string; // header name, e.g. "Authorization"
  auth_header_prefix: string; // value prefix, e.g. "Bearer "
  auth_me_path: string; // GET /auth/me path
  auth_login_path: string; // POST /auth/login path
  scope_access_map: ProxyApiScopeAccessMap;
}

const DEFAULTS: ProxyApiConfig = {
  external_url: '',
  internal_url: '',
  timeout_ms: 15000,
  retries: { max_attempts: 3, base_delay_ms: 1000, max_delay_ms: 8000 },
  auth_header_key: 'Authorization',
  auth_header_prefix: 'Bearer ',
  auth_me_path: '/api/v1/auth/me',
  auth_login_path: '/api/v1/auth/login',
  scope_access_map: {
    read_scope: 'proxy:read',
    write_scope: 'proxy:write',
    read_tier: 'read',
    read_write_tier: 'read-write',
    none_tier: 'none',
  },
};

function asStr(v: unknown, d: string): string {
  return typeof v === 'string' ? v : d;
}
function asNum(v: unknown, d: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : d;
}
function asObj<T extends object>(v: unknown, d: T): T {
  return v && typeof v === 'object' ? { ...d, ...(v as object) } as T : d;
}

/** Merge a raw DB value over the structural defaults + resolve env fallback. */
function normalize(raw: unknown): ProxyApiConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const cfg: ProxyApiConfig = {
    external_url: asStr(r.external_url, DEFAULTS.external_url),
    internal_url: asStr(r.internal_url, DEFAULTS.internal_url),
    timeout_ms: asNum(r.timeout_ms, DEFAULTS.timeout_ms),
    retries: asObj(r.retries, DEFAULTS.retries),
    auth_header_key: asStr(r.auth_header_key, DEFAULTS.auth_header_key),
    auth_header_prefix: asStr(r.auth_header_prefix, DEFAULTS.auth_header_prefix),
    auth_me_path: asStr(r.auth_me_path, DEFAULTS.auth_me_path),
    auth_login_path: asStr(r.auth_login_path, DEFAULTS.auth_login_path),
    scope_access_map: asObj(r.scope_access_map, DEFAULTS.scope_access_map),
  };
  // Env fallback when no DB url is set yet.
  if (!cfg.external_url && config.PROXY_API_BASE_URL) {
    cfg.external_url = config.PROXY_API_BASE_URL;
  }
  if (!cfg.internal_url) cfg.internal_url = cfg.external_url;
  // Ensure a scheme so axios gets a valid URL — a bare internal hostname like
  // "run-msapimp" or "run-msapimp:8080" gets http://; an explicit https:// is
  // preserved. Also strips trailing slashes (the client appends the path).
  cfg.external_url = ensureScheme(cfg.external_url);
  cfg.internal_url = ensureScheme(cfg.internal_url);
  return cfg;
}

function ensureScheme(url: string): string {
  if (!url) return url;
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return `http://${u}`.replace(/\/+$/, '');
  return u.replace(/\/+$/, '');
}

class AppConfigService {
  private cache: ProxyApiConfig | null = null;
  private cacheTs = 0;
  private readonly ttlMs = 60_000;

  async getProxyApiConfig(): Promise<ProxyApiConfig> {
    if (this.cache && Date.now() - this.cacheTs < this.ttlMs) return this.cache;
    let raw: unknown = null;
    try {
      const row = await postgres.one<{ value: unknown }>(
        "SELECT value FROM settings WHERE key = 'proxy_api'",
      );
      raw = row?.value ?? null;
    } catch (err) {
      // Settings table missing (pre-migration) — fall back to defaults + env.
      log.warn({ err }, 'settings read failed — using defaults');
    }
    this.cache = normalize(raw);
    this.cacheTs = Date.now();
    return this.cache;
  }

  /** Persist a new proxy_api config (validated upstream). Invalidates the cache. */
  async setProxyApiConfig(value: unknown, updatedBy: number | null): Promise<ProxyApiConfig> {
    const cfg = normalize(value);
    await postgres.query(
      `INSERT INTO settings (key, value, updated_by) VALUES ('proxy_api', $1::jsonb, $2)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_by = $2, updated_at = now()`,
      [JSON.stringify(cfg), updatedBy],
    );
    this.cache = cfg;
    this.cacheTs = Date.now();
    log.info({ updatedBy }, 'proxy_api config updated');
    return cfg;
  }

  invalidate(): void {
    this.cache = null;
  }
}

export const appConfigService = new AppConfigService();
