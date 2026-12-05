/**
 * GoogleSheetsService — pushes aggregated KPIs to a Google Sheet.
 *
 *  - Uses a service-account JSON key (GOOGLE_SERVICE_ACCOUNT_PATH).
 *  - Reads from Postgres (the source of truth).
 *  - Writes daily KPI rows (one row per marketplace per day) into the sheet
 *    GOOGLE_SPREADSHEET_ID, sheet tab "KPIs".
 *  - Errors are persisted into `google_sync_errors` for the admin panel.
 *
 * Called by the `google:sync` task handler (queued by the aggregator).
 */
import { google } from 'googleapis';
import { readFileSync, existsSync } from 'node:fs';
import { config } from '../../config/index.js';
import { postgres } from '../../database/PostgresManager.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('GoogleSheetsService');

const SHEET_TAB = 'KPIs';
const HEADER_ROW = ['date', 'marketplace', 'orders', 'revenue', 'units', 'avg_check', 'net_profit', 'margin'];

interface KpiRow {
  date_key: string;
  marketplace: string;
  orders: string;
  revenue: string;
  units: string;
  avg_check: string;
  net_profit: string;
  margin: string;
}

export class GoogleSheetsService {
  private authed = false;
  private sheetsClient?: Awaited<ReturnType<typeof google.sheets>>;

  /** Load the service-account key and create the sheets client. */
  async init(): Promise<void> {
    if (!config.GOOGLE_SPREADSHEET_ID) {
      log.info('google sync disabled — GOOGLE_SPREADSHEET_ID not set');
      return;
    }
    if (!existsSync(config.GOOGLE_SERVICE_ACCOUNT_PATH)) {
      log.warn({ path: config.GOOGLE_SERVICE_ACCOUNT_PATH }, 'service account key not found');
      return;
    }
    const key = JSON.parse(readFileSync(config.GOOGLE_SERVICE_ACCOUNT_PATH, 'utf8'));
    const auth = new google.auth.GoogleAuth({
      credentials: key,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    this.sheetsClient = google.sheets({ version: 'v4', auth });
    this.authed = true;
    log.info('google sheets client initialised');
  }

  isConfigured(): boolean {
    return this.authed && !!this.sheetsClient;
  }

  /** Push the last 30 days of KPIs. */
  async syncKpis(days = 30): Promise<number> {
    if (!this.isConfigured() || !this.sheetsClient) {
      log.warn('sync called but google sheets not configured');
      return 0;
    }
    const rows = await postgres.many<KpiRow>(
      `
      SELECT to_char(s.date_key, 'YYYY-MM-DD') AS date_key,
             s.marketplace, s.orders::text, s.revenue::text, s.units::text,
             s.avg_check::text, f.net_profit::text, f.margin::text
        FROM agg_sales s
        LEFT JOIN agg_finance f
          ON f.marketplace = s.marketplace AND f.date_key = s.date_key
       WHERE s.date_key >= now()::date - ($1 || ' days')::interval::date
         AND s.granularity = 'day'
       ORDER BY s.date_key DESC, s.marketplace
      `,
      [String(days)],
    );
    if (rows.length === 0) {
      log.info('no KPI rows to sync');
      return 0;
    }
    const values: string[][] = [HEADER_ROW, ...rows.map((r) => [r.date_key, r.marketplace, r.orders, r.revenue, r.units, r.avg_check, r.net_profit, r.margin])];
    try {
      await this.sheetsClient.spreadsheets.values.update({
        spreadsheetId: config.GOOGLE_SPREADSHEET_ID,
        range: `${SHEET_TAB}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values },
      });
      log.info({ rows: rows.length }, 'google sheets sync complete');
      return rows.length;
    } catch (err) {
      await logGoogleError(String(err), `${SHEET_TAB}!A1`);
      throw err;
    }
  }
}

async function logGoogleError(message: string, range: string): Promise<void> {
  try {
    await postgres.query(
      `INSERT INTO google_sync_errors (sheet_id, range, message) VALUES ($1, $2, $3)`,
      [config.GOOGLE_SPREADSHEET_ID, range, message.slice(0, 4000)],
    );
  } catch (err) {
    log.error({ err }, 'failed persisting google_sync_errors row');
  }
}

export const googleSheetsService = new GoogleSheetsService();
