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
 *   1. resolve the proxy_api spec (endpoints + static headers from the DB);
 *   2. pick a valid proxy_api token's HEADER map (decrypted from mp_tokens.headers
 *      — the user-entered Authorization header etc.);
 *   3. GET <proxy_api>/logs?limit=500 with those headers (merged with static
 *      Accept/Content-Type templates by ProxyApiClient);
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

const HEADER_ROW = ['timestamp', 'level', 'module', 'message', 'request_id', 'error_short', 'error_message', 'metadata'];
type LogRow = Record<(typeof HEADER_ROW)[number], unknown>;

class ProxyApiLogsSyncService {
  async sync(): Promise<void> {
    // Failures throw so QueueService.complete(jobId, msg) records them on the
    // schedule (last_status='FAILED' + last_error) and the panel shows ❌.
    const spec = await externalApiRepository.getSpec('proxy_api');
    if (!spec) {
      throw new Error('proxy_api not configured — run migration 012 / set PROXY_API_BASE_URL');
    }

    const headers = await this.pickHeaders();
    if (!headers) {
      throw new Error('no valid proxy_api token — add a proxy_api token with its Authorization header');
    }
    const res = await proxyApiClient.getLogs(headers, LIMIT);
    if (!res.ok || res.status < 200 || res.status >= 300) {
      throw new Error(`proxyapi logs fetch failed: ${res.error ?? 'unknown'} (status ${res.status})`);
    }
    const body = res.body;
    const entries = toArray(body);
    if (entries.length === 0) {
      // Soft no-op: the fetch succeeded, there are just no new logs to write.
      log.info('proxyapi returned no logs — nothing to sync');
      return;
    }
    const rows: string[][] = [
      [...HEADER_ROW],
      ...entries.slice(0, LIMIT).map((e) => HEADER_ROW.map((key) => str(e[key]))),
    ];
    // Let write errors propagate (e.g. sheet not configured yet) so they show
    // up as ❌ + last_error — prompts the admin to configure the sheet.
    await googleSheetsClient.clear(SHEET_KEY);
    await googleSheetsClient.writeValues(SHEET_KEY, undefined, rows);
    log.info({ fetched: entries.length, written: rows.length - 1 }, 'proxyapi logs synced to sheet');
  }

  /**
   * Pick the most recently updated valid proxy_api token's decrypted HEADER map.
   * Returns null when no usable token is stored.
   */
  private async pickHeaders(): Promise<Record<string, string> | null> {
    const row = await postgres.one<{ headers: string; iv: string; auth_tag: string }>(
      `SELECT headers, iv, auth_tag FROM mp_tokens
        WHERE kind = 'proxy_api' AND is_valid = true
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY updated_at DESC
        LIMIT 1`,
    );
    if (!row) return null;
    try {
      return JSON.parse(
        cryptoService.decrypt({ encrypted_value: row.headers, iv: row.iv, auth_tag: row.auth_tag }),
      ) as Record<string, string>;
    } catch (err) {
      log.warn({ err }, 'failed to decrypt proxy_api headers for logs sync');
      return null;
    }
  }
}

/** Coerce a logs response body into an array of objects. */
function toArray(body: unknown): LogRow[] {
  let raw: Record<string, unknown>[] = [];

  if (Array.isArray(body)) {
    raw = body.filter((x) => x && typeof x === 'object') as Record<string, unknown>[];
  } else if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    for (const k of ['logs', 'data', 'items', 'results']) {
      if (Array.isArray(o[k])) {
        raw = (o[k] as unknown[]).filter((x) => x && typeof x === 'object') as Record<string, unknown>[];
        break;
      }
    }
  }
  //console.log(`###=== ${JSON.stringify(raw)}`)
  // Приводим каждую запись строго к набору ключей из HEADER_ROW
  return raw.map((item) => {
    const row = {} as LogRow;
    for (const key of HEADER_ROW) {
      row[key] = item[key] ?? "";
    }
    return row;
  });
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
