/**
 * HTTP client factory — a thin Axios wrapper shared by every marketplace
 * adapter.
 *
 *  - Optional HTTP proxy (MP_HTTP_PROXY) for outbound calls.
 *  - Default timeouts tuned for marketplace APIs (30s).
 *  - Per-call retry with exponential backoff on 5xx and network errors.
 *  - Errors are logged with the marketplace + endpoint so the admin panel's
 *    `mp_errors` table can show them.
 */
import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { config } from '../../config/index.js';
import { moduleLogger } from '../../core/logger/index.js';
import { postgres } from '../../database/PostgresManager.js';
import { currentActor } from '../../core/requestContext.js';

const log = moduleLogger('httpClient');

export interface HttpClientOptions {
  marketplace: string;
  baseURL: string;
  /** Header factory called per request — keeps the token source pluggable.
   * Async so adapters can fetch a fresh token from TokenService on demand. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
}

export class MpHttpClient {
  private axios: AxiosInstance;
  private mp: string;
  private headerFactory: (() => Record<string, string> | Promise<Record<string, string>>) | undefined;

  constructor(opts: HttpClientOptions) {
    this.mp = opts.marketplace;
    this.headerFactory = opts.headers;
    const proxyUrl = config.MP_HTTP_PROXY || undefined;
    this.axios = axios.create({
      baseURL: opts.baseURL,
      timeout: 30_000,
      maxRedirects: 3,
      proxy: proxyUrl ? parseProxy(proxyUrl) : false,
      // Validate status: we want to log all non-2xx in our error table.
      validateStatus: () => true,
    });
  }

  /** GET with retry. Returns the parsed body, throws on persistent failure. */
  async get<T = unknown>(path: string, params?: Record<string, unknown>): Promise<T> {
    return this.request<T>({ method: 'GET', url: path, params });
  }

  async post<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>({ method: 'POST', url: path, data: body });
  }

  private async request<T>(cfg: AxiosRequestConfig): Promise<T> {
    const baseHeaders = this.headerFactory ? await this.headerFactory() : {};
    // Attribution headers sent on every outbound MP/proxyAPI call so external
    // services can track which project + which user/process made the request.
    const headers: Record<string, string> = {
      'X-Project-Id': config.PROJECT_ID,
      ...baseHeaders,
    };
    const actor = currentActor();
    if (actor) headers['X-Request-Actor'] = actor;
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.axios.request<T>({ ...cfg, headers });
        if (res.status >= 200 && res.status < 300) return res.data;
        // Persist non-2xx to mp_errors for the admin panel.
        await logMpError(this.mp, cfg.url ?? '', res.status, JSON.stringify(res.data).slice(0, 4000), cfg);
        if (res.status >= 500 && attempt < maxAttempts) {
          await backoff(attempt);
          continue;
        }
        throw new MpApiError(this.mp, cfg.url ?? '', res.status, res.data);
      } catch (err) {
        lastError = err;
        if (err instanceof MpApiError) throw err;
        if (attempt < maxAttempts) {
          await backoff(attempt);
          continue;
        }
        await logMpError(this.mp, cfg.url ?? '', 0, String(err), cfg);
        throw err;
      }
    }
    throw lastError;
  }
}

export class MpApiError extends Error {
  constructor(
    public readonly marketplace: string,
    public readonly url: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(`${marketplace} ${url} → ${status}`);
    this.name = 'MpApiError';
  }
}

function parseProxy(url: string): false | { host: string; port: number; protocol: string } {
  try {
    const u = new URL(url);
    return {
      host: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      protocol: u.protocol.replace(':', ''),
    };
  } catch {
    log.warn({ url }, 'invalid MP_HTTP_PROXY — ignoring');
    return false;
  }
}

function backoff(attempt: number): Promise<void> {
  const ms = Math.min(2000 * 2 ** (attempt - 1), 8000);
  return new Promise((r) => setTimeout(r, ms));
}

async function logMpError(
  mp: string,
  endpoint: string,
  status: number,
  message: string,
  payload: unknown,
): Promise<void> {
  try {
    await postgres.query(
      `
      INSERT INTO mp_errors (marketplace, endpoint, status_code, message, payload)
      VALUES ($1, $2, $3, $4, $5)
      `,
      [mp, endpoint, status, message.slice(0, 4000), JSON.stringify(payload).slice(0, 8000)],
    );
  } catch (err) {
    log.error({ err }, 'failed persisting mp_errors row');
  }
}
