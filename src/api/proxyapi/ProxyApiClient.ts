/**
 * ProxyApiClient — HTTP client for the ProxyAPI microservice.
 *
 * NOTHING is hardcoded here. The base URL, endpoint paths (/auth/me, /logs),
 * request timeout, retry policy and static header templates all come from the
 * `external_apis` catalog via ExternalApiRepository. The caller supplies the
 * runtime header map (the user-entered Authorization header etc., decrypted
 * from mp_tokens.headers); this class merges it with the static templates from
 * external_api_headers (Accept / Content-Type — anything NOT referencing
 * {{token}}, since auth now comes from the token row) and sends the request.
 *
 * Error handling (unchanged contract):
 *  - 5xx and network/timeout errors → retried with exponential backoff
 *    (base_delay_ms * 2^(attempt-1), capped at max_delay_ms). After max_attempts
 *    the last HTTP response is returned (5xx) or an ok:false result (network).
 *  - 4xx → returned to the caller verbatim (no retry); the caller decides.
 *  - Invalid JSON body → body is null, bodyText retained for logging.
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
  /** GET /auth/me — validate using the token's stored header map. */
  async getMe(headers: Record<string, string>): Promise<ProxyApiResult> {
    const { spec, url } = await this.resolve('auth_me');
    if (!spec || !url) return this.unconfigured('auth_me');
    const finalHeaders = await this.mergeHeaders(spec, headers);
    return this.request('GET', url, spec, { headers: finalHeaders });
  }

  /**
   * POST /auth/login — the body map (email/password from the email-token's
   * mp_tokens.headers field) is sent as the JSON request body; HTTP headers are
   * the static templates (Accept / Content-Type). Returns access_token on 200 so
   * the caller can create an oAuth## token from it.
   */
  async login(body: Record<string, string>): Promise<ProxyApiResult> {
    const { spec, url } = await this.resolve('auth_login');
    if (!spec || !url) return this.unconfigured('auth_login');
    const headers = await externalApiRepository.resolveHeaders(spec); // no {{token}}
    return this.request('POST', url, spec, { headers, data: body });
  }

  /** GET /logs?limit=N — latest log entries (Task 6). */
  async getLogs(headers: Record<string, string>, limit: number): Promise<ProxyApiResult> {
    const { spec, url } = await this.resolve('logs_list');
    if (!spec || !url) return this.unconfigured('logs_list');
    const finalUrl = url.includes('?') ? `${url}&limit=${limit}` : `${url}?limit=${limit}`;
    const finalHeaders = await this.mergeHeaders(spec, headers);
    return this.request('GET', finalUrl, spec, { headers: finalHeaders });
  }

  /**
   * Merge the token's runtime header map (from mp_tokens.headers) on top of the
   * static templates from external_api_headers (Accept / Content-Type and any
   * {{secret:...}} ones). Templates that reference {{token}} are skipped — the
   * auth header now lives in the token row, not in the template. Token headers
   * win on key collisions.
   */
  private async mergeHeaders(
    spec: ExternalApiSpec,
    tokenHeaders: Record<string, string>,
  ): Promise<Record<string, string>> {
    const staticHeaders = await externalApiRepository.resolveHeaders(spec);
    return { ...staticHeaders, ...tokenHeaders };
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
