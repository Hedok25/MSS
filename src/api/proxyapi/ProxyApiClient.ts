/**
 * ProxyApiClient — HTTP client for the ProxyAPI microservice (/auth/me, /auth/login).
 *
 * All request parameters (URL, timeout, retry policy, auth-header shape, endpoint
 * paths) come from ProxyApiConfig (DB-backed via AppConfigService) — nothing is
 * hardcoded here.
 *
 * Error handling (Task 3):
 *  - 5xx and network/timeout errors → retried with exponential backoff
 *    (base_delay_ms * 2^(attempt-1), capped at max_delay_ms). After max_attempts
 *    the last HTTP response is returned (5xx) or an ok:false result (network).
 *  - 4xx → returned to the caller verbatim (no retry); the caller decides.
 *  - Invalid JSON body → body is null, bodyText retained for logging.
 *  - Secrets are never logged: the request body (email/password) is never passed
 *    to the logger; response bodies are sanitised by the caller via safeBody().
 *    pino also auto-redacts token/access_token/password fields.
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { moduleLogger } from '../../core/logger/index.js';
import type { ProxyApiConfig } from '../../config/AppConfigService.js';

const log = moduleLogger('ProxyApiClient');

export interface ProxyApiResult {
  /** false = no HTTP response obtained (network/timeout failure after retries). */
  ok: boolean;
  /** HTTP status code (0 when ok=false). */
  status: number;
  /** Parsed JSON body, or null when the body was empty / unparseable. */
  body: unknown;
  /** Raw body text (for structured logging; caller strips secrets). */
  bodyText: string;
  /** Network error description when ok=false. */
  error?: string;
}

class ProxyApiClient {
  /** GET /auth/me with the given auth headers (key+prefix+token from config). */
  async getMe(headers: Record<string, string>, cfg: ProxyApiConfig): Promise<ProxyApiResult> {
    return this.request('GET', this.url(cfg, cfg.auth_me_path), cfg, { headers });
  }

  /** POST /auth/login. email/password are sent in the body and NEVER logged. */
  async login(email: string, password: string, cfg: ProxyApiConfig): Promise<ProxyApiResult> {
    return this.request('POST', this.url(cfg, cfg.auth_login_path), cfg, {
      headers: { accept: 'application/json', 'Content-Type': 'application/json' },
      data: { email, password },
    });
  }

  /** Prefer the internal URL for in-network calls, fall back to external. */
  private url(cfg: ProxyApiConfig, path: string): string {
    const base = (cfg.internal_url || cfg.external_url).replace(/\/$/, '');
    return `${base}${path}`;
  }

  private async request(
    method: 'GET' | 'POST',
    url: string,
    cfg: ProxyApiConfig,
    opts: { headers: Record<string, string>; data?: unknown },
  ): Promise<ProxyApiResult> {
    const max = Math.max(1, Math.floor(cfg.retries.max_attempts));
    let lastErr: string | undefined;
    let lastStatus5xx: { status: number; body: unknown; bodyText: string } | null = null;

    for (let attempt = 1; attempt <= max; attempt++) {
      const ac: AxiosRequestConfig = {
        method,
        url,
        headers: opts.headers,
        data: opts.data,
        timeout: cfg.timeout_ms,
        validateStatus: () => true, // never throw on non-2xx; we inspect status
      };
      try {
        const res = await axios(ac);
        const bodyText = typeof res.data === 'string' ? res.data : safeStringify(res.data);
        const body = parseJson(bodyText);

        if (res.status >= 500) {
          lastStatus5xx = { status: res.status, body, bodyText };
          if (attempt < max) {
            log.warn({ status: res.status, url, attempt, max }, 'proxyapi 5xx — retrying');
            await sleep(this.backoff(attempt, cfg));
            continue;
          }
          // Retries exhausted on 5xx — return the response (caller won't invalidate).
          log.error({ status: res.status, url, max }, 'proxyapi 5xx after retries — validity unchanged');
          return { ok: true, status: res.status, body, bodyText };
        }
        // 2xx / 4xx — return to caller.
        return { ok: true, status: res.status, body, bodyText };
      } catch (err) {
        lastErr = describeErr(err);
        if (attempt < max) {
          log.warn({ url, attempt, max, err: lastErr }, 'proxyapi network error — retrying');
          await sleep(this.backoff(attempt, cfg));
          continue;
        }
      }
    }
    // Retries exhausted with no usable HTTP response.
    if (lastStatus5xx) {
      return { ok: true, status: lastStatus5xx.status, body: lastStatus5xx.body, bodyText: lastStatus5xx.bodyText };
    }
    log.error({ url, max, err: lastErr }, 'proxyapi request failed after retries — validity unchanged');
    return { ok: false, status: 0, body: null, bodyText: '', error: lastErr ?? 'request failed' };
  }

  private backoff(attempt: number, cfg: ProxyApiConfig): number {
    const { base_delay_ms, max_delay_ms } = cfg.retries;
    return Math.min(base_delay_ms * 2 ** (attempt - 1), max_delay_ms);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
function safeStringify(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    return '';
  }
}
function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Invalid JSON — caller logs bodyText, doesn't crash.
    return null;
  }
}
function describeErr(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: string; message?: string };
    if (e.code) return `${e.code}: ${e.message ?? ''}`;
    if (e.message) return e.message;
  }
  return String(err);
}

export const proxyApiClient = new ProxyApiClient();
