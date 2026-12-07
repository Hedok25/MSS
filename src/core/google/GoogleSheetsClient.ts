/**
 * GoogleSheetsClient — generic, Postgres-backed Google Sheets client (Tasks 4 + 5).
 *
 * Service-account credentials, sheets and ranges are read from Postgres
 * (migration 013) — nothing is loaded from a file or hardcoded. Business code
 * addresses a sheet by its `unique_key` (e.g. 'proxyapi_logs') and optionally a
 * range by its `unique_key` (e.g. 'logs_all'); the client resolves the
 * spreadsheet id, tab name, range and auth from the DB.
 *
 * Surface is intentionally small ("не усложнять"):
 *   clear(sheetKey, rangeKey?)          — clear a whole sheet or a named range
 *   getValues(sheetKey, rangeKey?)      — read a whole sheet or a named range
 *   writeValues(sheetKey, rangeKey, v)  — write a 2D array (rangeKey optional → A1)
 *   writeCell(sheetKey, rangeKey, val)  — convenience for a single cell
 *
 * Auth clients are cached per service-account id; specs (sheet/range lookups)
 * are cached briefly so a cron loop doesn't hammer the DB.
 */
import { google } from 'googleapis';
import { postgres } from '../../database/PostgresManager.js';
import { cryptoService } from '../../security/CryptoService.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('GoogleSheetsClient');

type SheetsClient = Awaited<ReturnType<typeof google.sheets>>;

interface SheetRow {
  account_id: string;
  spreadsheet_id: string;
  sheet_name: string;
}
interface RangeRow {
  range: string;
}

class GoogleSheetsClient {
  private authClients = new Map<string, SheetsClient>();
  private sheetCache = new Map<string, { row: SheetRow; ts: number }>();
  private rangeCache = new Map<string, { range: string | null; ts: number }>();
  private readonly cacheTtlMs = 30_000;

  /** Clear a whole sheet (rangeKey omitted) or a named range. */
  async clear(sheetKey: string, rangeKey?: string): Promise<void> {
    const { client, spreadsheetId, sheetName } = await this.resolveSheet(sheetKey);
    const range = await this.fullRangeForClear(sheetName, rangeKey);
    await client.spreadsheets.values.clear({ spreadsheetId, range });
    log.debug({ sheetKey, rangeKey, range }, 'sheet cleared');
  }

  /** Read a whole sheet (rangeKey omitted) or a named range → 2D array. */
  async getValues(sheetKey: string, rangeKey?: string): Promise<string[][]> {
    const { client, spreadsheetId, sheetName } = await this.resolveSheet(sheetKey);
    const range = await this.fullRangeForRead(sheetName, rangeKey);
    const res = await client.spreadsheets.values.get({ spreadsheetId, range });
    return (res.data.values as string[][] | undefined) ?? [];
  }

  /** Write a 2D array; rangeKey optional (defaults to <sheet>!A1). */
  async writeValues(sheetKey: string, rangeKey: string | undefined, values: string[][]): Promise<void> {
    const { client, spreadsheetId, sheetName } = await this.resolveSheet(sheetKey);
    const range = await this.fullRangeForWrite(sheetName, rangeKey);
    await client.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'RAW',
      requestBody: { values },
    });
    log.debug({ sheetKey, rangeKey, rows: values.length }, 'sheet written');
  }

  /** Convenience: write a single value into a range (typically one cell). */
  async writeCell(sheetKey: string, rangeKey: string, value: string): Promise<void> {
    await this.writeValues(sheetKey, rangeKey, [[value]]);
  }

  /** Drop cached sheet/range lookups (call after admin edits). */
  invalidate(sheetKey?: string): void {
    if (sheetKey) {
      this.sheetCache.delete(sheetKey);
      this.rangeCache.clear(); // ranges are keyed by their own key, cheap to drop all
    } else {
      this.sheetCache.clear();
      this.rangeCache.clear();
    }
  }

  // ---- internals ----

  private async resolveSheet(sheetKey: string): Promise<{ client: SheetsClient; spreadsheetId: string; sheetName: string }> {
    const cached = this.sheetCache.get(sheetKey);
    let row = cached?.row;
    if (!row || Date.now() - cached!.ts > this.cacheTtlMs) {
      const r = await postgres.one<SheetRow>(
        `SELECT account_id::text, spreadsheet_id, sheet_name
           FROM gsheets_sheets WHERE unique_key = $1`,
        [sheetKey],
      );
      if (!r) throw new Error(`gsheets sheet not configured: ${sheetKey}`);
      row = { account_id: r.account_id, spreadsheet_id: r.spreadsheet_id, sheet_name: r.sheet_name };
      this.sheetCache.set(sheetKey, { row, ts: Date.now() });
    }
    const client = await this.clientFor(row.account_id);
    return { client, spreadsheetId: row.spreadsheet_id, sheetName: row.sheet_name };
  }

  private async resolveRange(rangeKey: string): Promise<string | null> {
    const cached = this.rangeCache.get(rangeKey);
    if (cached && Date.now() - cached.ts < this.cacheTtlMs) return cached.range;
    const r = await postgres.one<RangeRow>(
      `SELECT range FROM gsheets_ranges WHERE unique_key = $1`,
      [rangeKey],
    );
    const range = r?.range ?? null;
    this.rangeCache.set(rangeKey, { range, ts: Date.now() });
    return range;
  }

  /** whole-sheet clear → just the tab name; named range → as stored (sheet-prefixed if A1). */
  private async fullRangeForClear(sheetName: string, rangeKey?: string): Promise<string> {
    if (!rangeKey) return sheetName;
    const r = await this.resolveRange(rangeKey);
    if (!r) return sheetName;
    return normalizeRange(sheetName, r);
  }

  /** whole-sheet read → tab name; named range → as stored. */
  private async fullRangeForRead(sheetName: string, rangeKey?: string): Promise<string> {
    if (!rangeKey) return sheetName;
    const r = await this.resolveRange(rangeKey);
    if (!r) return sheetName;
    return normalizeRange(sheetName, r);
  }

  /** write needs a start cell → default to <sheet>!A1 when no range given. */
  private async fullRangeForWrite(sheetName: string, rangeKey?: string): Promise<string> {
    if (rangeKey) {
      const r = await this.resolveRange(rangeKey);
      if (r) return normalizeRange(sheetName, r);
    }
    return `${sheetName}!A1`;
  }

  /** Build + cache an authenticated sheets client for a service-account id. */
  private async clientFor(accountId: string): Promise<SheetsClient> {
    const cached = this.authClients.get(accountId);
    if (cached) return cached;
    const row = await postgres.one<{ encrypted_value: string; iv: string; auth_tag: string }>(
      `SELECT encrypted_value, iv, auth_tag FROM gsheets_service_accounts
        WHERE id = $1 AND is_active = true`,
      [accountId],
    );
    if (!row) throw new Error(`gsheets service account not found / inactive: id=${accountId}`);
    const creds = JSON.parse(cryptoService.decrypt(row)) as Record<string, unknown>;
    const auth = new google.auth.GoogleAuth({
      credentials: creds,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    const client = google.sheets({ version: 'v4', auth });
    this.authClients.set(accountId, client);
    return client;
  }
}

/**
 * Turn a stored range into a full `Sheet!Range` string.
 *  - already has `!` → use as-is (caller pinned the sheet).
 *  - looks like A1-notation (e.g. `A1:Z501`, `B2`) → prefix with the sheet name.
 *  - otherwise treat as a Sheets named range → use as-is.
 */
function normalizeRange(sheetName: string, range: string): string {
  if (range.includes('!')) return range;
  if (/^[A-Za-z]+\d+/.test(range)) return `${sheetName}!${range}`;
  return range; // named range
}

export const googleSheetsClient = new GoogleSheetsClient();
