/**
 * ExternalApiRepository — DB-backed catalog of external APIs (Tasks 1 + 2).
 *
 * Replaces the hardcoded URLs / header shapes / endpoint paths that used to live
 * in `settings.proxy_api`. Now each external API (proxy_api, wb, ozon, ...) is a
 * row in `external_apis`, with child rows for its endpoints
 * (`external_api_endpoints`) and header templates (`external_api_headers`).
 *
 * Business code asks for a fully-resolved spec by `api_kind`:
 *
 *   const spec = await externalApiRepository.getSpec('proxy_api');
 *   if (!spec) { ...not configured... }
 *   const url = externalApiRepository.resolveUrl(spec, 'auth_me');
 *   const headers = await externalApiRepository.resolveHeaders(spec, { token });
 *
 * Header value templates support two placeholders:
 *   {{token}}           — substituted with a runtime bearer token from the
 *                         caller. If the caller supplies no token, headers that
 *                         reference {{token}} are SKIPPED (so the same template
 *                         set serves both /auth/me (with token) and /auth/login
 *                         (without)).
 *   {{secret:<key>}}    — resolved from `encrypted_secrets` via CryptoService
 *                         (batch-loaded once per request). Lets the admin wire a
 *                         marketplace token into a header without pasting the
 *                         plaintext into the headers table.
 *
 * Specs are cached per api_kind for 60s; `invalidate()` is called on admin upsert.
 */
import { postgres } from '../../database/PostgresManager.js';
import { cryptoService } from '../../security/CryptoService.js';
import { config } from '../../config/index.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('ExternalApiRepository');

export interface ExternalApiRetryConfig {
  max_attempts: number;
  base_delay_ms: number;
  max_delay_ms: number;
}

export interface ExternalApiEndpoint {
  code: string;
  method: string;
  path: string;
  fullUrlOverride: string | null;
  label: string;
  comment: string;
}

export interface ExternalApiHeader {
  headerKey: string;
  headerValue: string;
  isSecret: boolean;
  comment: string;
}

export interface ExternalApiSpec {
  apiKind: string;
  name: string;
  baseUrl: string;
  internalUrl: string;
  timeoutMs: number;
  retries: ExternalApiRetryConfig;
  comment: string;
  endpoints: Map<string, ExternalApiEndpoint>;
  headerTemplates: ExternalApiHeader[];
}

/** Input shape for the admin upsert (full spec replace). */
export interface ExternalApiInput {
  api_kind: string;
  name: string;
  base_url: string;
  internal_url?: string;
  timeout_ms: number;
  retries: ExternalApiRetryConfig;
  comment?: string;
  endpoints: Array<{
    code: string;
    method: string;
    path: string;
    full_url_override?: string | null;
    label?: string;
    comment?: string;
  }>;
  headers: Array<{
    header_key: string;
    header_value: string;
    is_secret?: boolean;
    comment?: string;
  }>;
}

interface ApiRow {
  id: string;
  api_kind: string;
  name: string;
  base_url: string;
  internal_url: string;
  timeout_ms: number;
  retries: ExternalApiRetryConfig;
  comment: string;
  is_active: boolean;
}
interface EndpointRow {
  api_id: string;
  code: string;
  method: string;
  path: string;
  full_url_override: string | null;
  label: string;
  comment: string;
}
interface HeaderRow {
  api_id: string;
  header_key: string;
  header_value: string;
  is_secret: boolean;
  comment: string;
}

class ExternalApiRepository {
  private cache = new Map<string, { spec: ExternalApiSpec | null; ts: number }>();
  private readonly ttlMs = 60_000;

  /** Load + cache a resolved spec by api_kind; null when the API is not configured. */
  async getSpec(apiKind: string): Promise<ExternalApiSpec | null> {
    const cached = this.cache.get(apiKind);
    if (cached && Date.now() - cached.ts < this.ttlMs) return cached.spec;

    const api = await postgres.one<ApiRow>(
      `SELECT id::text, api_kind, name, base_url, internal_url, timeout_ms, retries, comment, is_active
         FROM external_apis WHERE api_kind = $1 AND is_active = true`,
      [apiKind],
    );
    if (!api) {
      this.cache.set(apiKind, { spec: null, ts: Date.now() });
      return null;
    }
    const [endpoints, headers] = await Promise.all([
      postgres.many<EndpointRow>(
        `SELECT api_id::text, code, method, path, full_url_override, label, comment
           FROM external_api_endpoints WHERE api_id = $1 AND is_active = true`,
        [api.id],
      ),
      postgres.many<HeaderRow>(
        `SELECT api_id::text, header_key, header_value, is_secret, comment
           FROM external_api_headers WHERE api_id = $1`,
        [api.id],
      ),
    ]);

    const spec: ExternalApiSpec = {
      apiKind: api.api_kind,
      name: api.name,
      baseUrl: withScheme(api.base_url || config.PROXY_API_BASE_URL || ''),
      internalUrl: withScheme(api.internal_url || api.base_url || config.PROXY_API_BASE_URL || ''),
      timeoutMs: api.timeout_ms,
      retries: api.retries,
      comment: api.comment,
      endpoints: new Map(endpoints.map((e) => [e.code, {
        code: e.code, method: e.method, path: e.path,
        fullUrlOverride: e.full_url_override, label: e.label, comment: e.comment,
      }])),
      headerTemplates: headers.map((h) => ({
        headerKey: h.header_key, headerValue: h.header_value,
        isSecret: h.is_secret, comment: h.comment,
      })),
    };
    this.cache.set(apiKind, { spec, ts: Date.now() });
    return spec;
  }

  /** Resolve the absolute URL for an endpoint code, or null when missing. */
  resolveUrl(spec: ExternalApiSpec, code: string): string | null {
    const ep = spec.endpoints.get(code);
    if (!ep) return null;
    if (ep.fullUrlOverride) return withScheme(ep.fullUrlOverride);
    const base = (spec.internalUrl || spec.baseUrl);
    if (!base) return null;
    return `${base.replace(/\/+$/, '')}${ep.path}`;
  }

  /**
   * Resolve header templates into a plain {key: value} record.
   * `{{token}}` is substituted from `ctx.token`; headers that reference
   * `{{token}}` are SKIPPED when no token is supplied. `{{secret:<key>}}` is
   * resolved (batch) from `encrypted_secrets`; missing secrets become ''.
   */
  async resolveHeaders(
    spec: ExternalApiSpec,
    ctx: { token?: string } = {},
  ): Promise<Record<string, string>> {
    const secretKeys = new Set<string>();
    for (const h of spec.headerTemplates) {
      for (const m of h.headerValue.matchAll(/\{\{secret:([^}]+)\}\}/g)) {
        if (m[1]) secretKeys.add(m[1]);
      }
    }
    const secrets = secretKeys.size > 0 ? await cryptoService.loadMany([...secretKeys]) : {};

    const out: Record<string, string> = {};
    for (const h of spec.headerTemplates) {
      let val = h.headerValue;
      if (val.includes('{{token}}')) {
        if (!ctx.token) continue; // no runtime token → skip the auth header
        val = val.split('{{token}}').join(ctx.token);
      }
      val = val.replace(/\{\{secret:([^}]+)\}\}/g, (_m, k) => secrets[k as string] ?? '');
      out[h.headerKey] = val;
    }
    return out;
  }

  /** Drop the cached spec (one api_kind, or everything). Called on admin writes. */
  invalidate(apiKind?: string): void {
    if (apiKind) this.cache.delete(apiKind);
    else this.cache.clear();
  }

  // ---- admin: list + upsert (full-spec replace) ----

  /** List every API with its endpoints + headers (admin panel). */
  async listAll(): Promise<unknown[]> {
    const apis = await postgres.many<ApiRow & { id: string }>(
      `SELECT id::text, api_kind, name, base_url, internal_url, timeout_ms, retries, comment, is_active
         FROM external_apis ORDER BY api_kind`,
    );
    const eps = await postgres.many<EndpointRow & { id: string }>(
      `SELECT id::text, api_id::text, code, method, path, full_url_override, label, comment
         FROM external_api_endpoints ORDER BY api_id, code`,
    );
    const hdrs = await postgres.many<HeaderRow & { id: string }>(
      `SELECT id::text, api_id::text, header_key, header_value, is_secret, comment
         FROM external_api_headers ORDER BY api_id, header_key`,
    );
    return apis.map((a) => ({
      ...a,
      endpoints: eps.filter((e) => e.api_id === a.id),
      headers: hdrs.filter((h) => h.api_id === a.id),
    }));
  }

  /** Upsert an API and REPLACE its endpoints + headers atomically. */
  async upsertSpec(input: ExternalApiInput, updatedBy: number | null): Promise<void> {
    await postgres.transaction(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO external_apis (api_kind, name, base_url, internal_url, timeout_ms, retries, comment)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
         ON CONFLICT (api_kind) DO UPDATE SET
           name=EXCLUDED.name, base_url=EXCLUDED.base_url, internal_url=EXCLUDED.internal_url,
           timeout_ms=EXCLUDED.timeout_ms, retries=EXCLUDED.retries, comment=EXCLUDED.comment,
           updated_at=now()
         RETURNING id::text`,
        [input.api_kind, input.name, input.base_url, input.internal_url ?? '',
         input.timeout_ms, JSON.stringify(input.retries), input.comment ?? ''],
      );
      const apiId = r.rows[0]?.id;
      if (!apiId) throw new Error('external_apis upsert returned no id');
      await c.query('DELETE FROM external_api_endpoints WHERE api_id=$1', [apiId]);
      await c.query('DELETE FROM external_api_headers WHERE api_id=$1', [apiId]);
      for (const e of input.endpoints) {
        await c.query(
          `INSERT INTO external_api_endpoints
             (api_id, code, method, path, full_url_override, label, comment)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [apiId, e.code, e.method, e.path, e.full_url_override ?? null, e.label ?? '', e.comment ?? ''],
        );
      }
      for (const h of input.headers) {
        await c.query(
          `INSERT INTO external_api_headers
             (api_id, header_key, header_value, is_secret, comment)
           VALUES ($1,$2,$3,$4,$5)`,
          [apiId, h.header_key, h.header_value, h.is_secret ?? false, h.comment ?? ''],
        );
      }
      void updatedBy;
    });
    this.invalidate(input.api_kind);
    log.info({ apiKind: input.api_kind }, 'external api spec upserted');
  }
}

/** Ensure a URL has a scheme so axios accepts it. Bare hostnames get http://. */
function withScheme(url: string): string {
  if (!url) return '';
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return `http://${u}`.replace(/\/+$/, '');
  return u.replace(/\/+$/, '');
}

export const externalApiRepository = new ExternalApiRepository();
