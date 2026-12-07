/**
 * ProxyApiLogsSyncService — Task 6.
 *
 * Cron-driven (every 5 min, schedule `proxyapi:logs-sync`): fetches the latest
 * 500 log entries from the ProxyAPI and writes them into a Google Sheet — the
 * sheet is cleared first, then the 500 rows are written. Target sheet is the
 * `gsheets_sheets` row with unique_key = 'proxyapi_logs' (configurable via the
 * admin gsheets routes / directly in the DB).
 *
 * Flow:
 *   1. resolve the proxy_api spec (endpoints/headers come from the DB);
 *   2. pick a valid oAuth<id> token (any user whose proxy_api token is valid);
 *   3. GET <proxy_api>/logs?limit=500 with the resolved auth headers;
 *   4. map each log to a row [timestamp, level, module, message, request_id];
 *   5. clear the target sheet, then write the rows (header + up to 500).
 *
 * Failures (missing spec / token, fetch error, sheet-write error) PROPAGATE so
 * QueueService.complete() records them on the schedule (last_status='FAILED' +
 * last_error) and the admin panel shows ❌. Only "fetched 0 logs" is a soft
 * no-op (the run succeeded, there was just nothing new to write).
 */
import { postgres } from '../../database/PostgresManager.js';
import { cryptoService } from '../../security/CryptoService.js';
import { externalApiRepository } from '../external/ExternalApiRepository.js';
import { proxyApiClient } from '../../api/proxyapi/ProxyApiClient.js';
import { googleSheetsClient } from '../google/GoogleSheetsClient.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('ProxyApiLogsSyncService');

/** gsheets_sheets.unique_key for the ProxyAPI logs target. */
const SHEET_KEY = 'proxyapi_logs';
const LIMIT = 500;

const HEADER_ROW = ['timestamp', 'level', 'module', 'message', 'request_id'];

class ProxyApiLogsSyncService {
  async sync(): Promise<void> {
    // Failures throw so QueueService.complete(jobId, msg) records them on the
    // schedule (last_status='FAILED' + last_error) and the panel shows ❌.
    const spec = await externalApiRepository.getSpec('proxy_api');
    if (!spec) {
      throw new Error('proxy_api not configured — run migration 012 / set PROXY_API_BASE_URL');
    }

    const token = await this.pickToken();
    if (!token) {
      throw new Error('no valid proxy_api oAuth token — link an MP account (oAuth<id>) first');
    }

    const res = await proxyApiClient.getLogs(token, LIMIT);
    if (!res.ok || res.status < 200 || res.status >= 300) {
      throw new Error(`proxyapi logs fetch failed: ${res.error ?? 'unknown'} (status ${res.status})`);
    }

    const entries = toArray(res.body);
    if (entries.length === 0) {
      // Soft no-op: the fetch succeeded, there are just no new logs to write.
      log.info('proxyapi returned no logs — nothing to sync');
      return;
    }

    const rows = [HEADER_ROW, ...entries.slice(0, LIMIT).map(logRow)];
    // Let write errors propagate (e.g. sheet not configured yet) so they show
    // up as ❌ + last_error — prompts the admin to configure the sheet.
    await googleSheetsClient.clear(SHEET_KEY);
    await googleSheetsClient.writeValues(SHEET_KEY, undefined, rows);
    log.info({ fetched: entries.length, written: rows.length - 1 }, 'proxyapi logs synced to sheet');
  }

  /** Pick any valid proxy_api oAuth<id> token (most recently refreshed wins). */
  private async pickToken(): Promise<string | null> {
    const row = await postgres.one<{ encrypted_value: string; iv: string; auth_tag: string }>(
      `SELECT encrypted_value, iv, auth_tag FROM mp_tokens
        WHERE kind = 'proxy_api' AND is_valid = true
          AND label ~ '^oAuth[0-9]+$'
        ORDER BY updated_at DESC
        LIMIT 1`,
    );
    if (!row) return null;
    try {
      const creds = JSON.parse(cryptoService.decrypt(row)) as Record<string, string>;
      return creds.token ?? creds.access_token ?? null;
    } catch (err) {
      log.warn({ err }, 'failed to decrypt proxy_api oAuth token for logs sync');
      return null;
    }
  }
}

/** Coerce a logs response body into an array of objects. */
function toArray(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.filter((x) => x && typeof x === 'object') as Record<string, unknown>[];
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    // Common envelopes: { logs: [...] } / { data: [...] } / { items: [...] }.
    for (const k of ['logs', 'data', 'items', 'results']) {
      if (Array.isArray(o[k])) return o[k] as Record<string, unknown>[];
    }
  }
  return [];
}

/** Map a log entry to a flat CSV-like row. Unknown/missing fields → ''. */
function logRow(e: Record<string, unknown>): string[] {
  return [
    str(e.timestamp ?? e.created_at ?? e.time ?? e.date),
    str(e.level ?? e.severity),
    str(e.module ?? e.logger ?? e.source),
    str(e.message ?? e.msg ?? e.text),
    str(e.request_id ?? e.requestId ?? e.trace_id),
  ];
}

function str(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Date) return v.toISOString();
  try {
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  } catch {
    return '';
  }
}

export const proxyApiLogsSyncService = new ProxyApiLogsSyncService();
