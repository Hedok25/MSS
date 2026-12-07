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
 * Every step is failure-tolerant: a missing spec / token / sheet logs a WARN
 * and skips the run instead of crashing the worker.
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
    const spec = await externalApiRepository.getSpec('proxy_api');
    if (!spec) {
      log.warn('proxy_api not configured — skip logs sync');
      return;
    }

    const token = await this.pickToken();
    if (!token) {
      log.warn('no valid proxy_api oAuth token — skip logs sync');
      return;
    }

    const res = await proxyApiClient.getLogs(token, LIMIT);
    if (!res.ok || res.status < 200 || res.status >= 300) {
      log.warn({ ok: res.ok, status: res.status, error: res.error }, 'proxyapi logs fetch failed — skip sync');
      return;
    }

    const entries = toArray(res.body);
    if (entries.length === 0) {
      log.info('proxyapi returned no logs — nothing to sync');
      return;
    }

    const rows = [HEADER_ROW, ...entries.slice(0, LIMIT).map(logRow)];
    try {
      await googleSheetsClient.clear(SHEET_KEY);
      await googleSheetsClient.writeValues(SHEET_KEY, undefined, rows);
      log.info({ fetched: entries.length, written: rows.length - 1 }, 'proxyapi logs synced to sheet');
    } catch (err) {
      // Most likely the sheet isn't configured yet (gsheets_sheets row missing).
      log.warn({ err, sheetKey: SHEET_KEY }, 'google sheets write failed — is the sheet configured?');
    }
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
