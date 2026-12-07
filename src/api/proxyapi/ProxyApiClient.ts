/**
 * ProxyApiClient — HTTP client for the ProxyAPI microservice.
 *
 * NOTHING is hardcoded here. The base URL, endpoint paths (/auth/me, /auth/login,
 * /logs), request timeout, retry policy and header templates all come from the
 * `external_apis` catalog (Tasks 1 + 2) via ExternalApiRepository. The caller
 * passes only the runtime bits: a bearer token (for /auth/me and /logs) or an
 * email/password pair (for /auth/login). Header templates — including the
 * `Authorization: Bearer {{token}}` shape — live in `external_api_headers` and
 * are resolved by the repository; this class never builds an auth header itself.
 *
 * Error handling (unchanged contract):
 *  - 5xx and network/timeout errors → retried with exponential backoff
 *    (base_delay_ms * 2^(attempt-1), capped at max_delay_ms). After max_attempts
 *    the last HTTP response is returned (5xx) or an ok:false result (network).
 *  - 4xx → returned to the caller verbatim (no retry); the caller decides.
 *  - Invalid JSON body → body is null, bodyText retained for logging.
 *  - Secrets are never logged: the request body (email/password) is never passed
 *    to the logger; response bodies are sanitised by the caller via safeBody().
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { externalApiRepository, type ExternalApiSpec } from '../../core/external/ExternalApiRepository.js';
import { moduleLogger } from '../../core/logger/index.js';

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
  /** GET /auth/me — validate the given bearer token. */
  async getMe(token: string): Promise<ProxyApiResult> {
    const { spec, url } = await this.resolve('auth_me');
    if (!spec || !url) return this.unconfigured('auth_me');
    const headers = await externalApiRepository.resolveHeaders(spec, { token });
    return this.request('GET', url, spec, { headers });
  }

  /** POST /auth/login — email/password are sent in the body and NEVER logged. */
  async login(email: string, password: string): Promise<ProxyApiResult> {
    const { spec, url } = await this.resolve('auth_login');
    if (!spec || !url) return this.unconfigured('auth_login');
    // No {{token}} available at login time → the Authorization template is skipped
    // automatically; Accept/Content-Type templates still apply.
    const headers = await externalApiRepository.resolveHeaders(spec, {});
    return this.request('POST', url, spec, { headers, data: { email, password } });
  }

  /** GET /logs?limit=N — latest log entries (Task 6). */
  async getLogs(token: string, limit: number): Promise<ProxyApiResult> {
    const { spec, url } = await this.resolve('logs_list');
    if (!spec || !url) return this.unconfigured('logs_list');
    const finalUrl = url.includes('?') ? `${url}&limit=${limit}` : `${url}?limit=${limit}`;
    const headers = await externalApiRepository.resolveHeaders(spec, { token });
    return this.request('GET', finalUrl, spec, { headers });
  }

  /** Resolve (spec, absolute url) for an endpoint code; url null when missing. */
  private async resolve(code: string): Promise<{ spec: ExternalApiSpec | null; url: string | null }> {
    const spec = await externalApiRepository.getSpec('proxy_api');
    if (!spec) return { spec: null, url: null };
    return { spec, url: externalApiRepository.resolveUrl(spec, code) };
  }

  private unconfigured(code: string): ProxyApiResult {
    log.warn({ code }, 'proxy_api endpoint not configured — request skipped');
    return { ok: false, status: 0, body: null, bodyText: '', error: 'not_configured' };
  }

  private async request(
    method: 'GET' | 'POST',
    url: string,
    spec: ExternalApiSpec,
    opts: { headers: Record<string, string>; data?: unknown },
  ): Promise<ProxyApiResult> {
    const max = Math.max(1, Math.floor(spec.retries.max_attempts));
    let lastErr: string | undefined;
    let lastStatus5xx: { status: number; body: unknown; bodyText: string } | null = null;

    for (let attempt = 1; attempt <= max; attempt++) {
      const ac: AxiosRequestConfig = {
        method,
        url,
        headers: opts.headers,
        data: opts.data,
        timeout: spec.timeoutMs,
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
            await sleep(this.backoff(attempt, spec));
            continue;
          }
          log.error({ status: res.status, url, max }, 'proxyapi 5xx after retries — validity unchanged');
          return { ok: true, status: res.status, body, bodyText };
        }
        // 2xx / 4xx — return to caller.
        return { ok: true, status: res.status, body, bodyText };
      } catch (err) {
        lastErr = describeErr(err);
        if (attempt < max) {
          log.warn({ url, attempt, max, err: lastErr }, 'proxyapi network error — retrying');
          await sleep(this.backoff(attempt, spec));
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

  private backoff(attempt: number, spec: ExternalApiSpec): number {
    const { base_delay_ms, max_delay_ms } = spec.retries;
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
