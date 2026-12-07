/**
 * WB (Wildberries) adapter — fetches orders + stocks from the WB supplier API
 * and persists them through `MpRepository`.
 *
 * Endpoints (real WB API):
 *  - Orders:        POST https://statistics-api.wildberries.ru/api/v1/supplier/orders
 *  - Stocks:        GET  https://suppliers-api.wildberries.ru/api/v2/stocks?date=YYYY-MM-DD
 *
 * Auth: a single bearer token (`wb:token`).
 *
 * `fetchAndSave()` is the entry point called by the `mp:wb:fetch` task handler.
 */
import { MpHttpClient } from '../mp/httpClient.js';
import { mpRepository, type MpUpsertRow } from '../mp/MpRepository.js';
import { mpCredentialsLoader } from '../mp/MpCredentialsLoader.js';
import { tokenService } from '../../security/TokenService.js';
import { moduleLogger } from '../../core/logger/index.js';
import type { Marketplace } from '../../config/index.js';
import type { MarketplaceConnector } from '../mp/Connector.js';

const log = moduleLogger('WbAdapter');

const ORDERS_URL = 'https://statistics-api.wildberries.ru';
const STOCKS_URL = 'https://suppliers-api.wildberries.ru';

interface WbOrder {
  odid: string;
  barCode: string;
  totalPrice: number;
  createdAt: string;
  [k: string]: unknown;
}

interface WbStock {
  barcode: string;
  amount: number;
  [k: string]: unknown;
}

export class WbAdapter implements MarketplaceConnector {
  readonly id = 'wb';
  readonly label = 'Wildberries';
  readonly credentialKeys = ['wb:token'] as const;
  private ordersClient: MpHttpClient;
  private stocksClient: MpHttpClient;
  private readonly mp: Marketplace = 'wb';

  constructor() {
    this.ordersClient = new MpHttpClient({
      marketplace: this.mp,
      baseURL: ORDERS_URL,
      headers: async () => {
        const h = await tokenService.getActiveHeaders('wb', 'statistics');
        if (h) return h;
        const token = mpCredentialsLoader.get().wb?.token ?? '';
        return { Authorization: `Bearer ${token}` };
      },
    });
    this.stocksClient = new MpHttpClient({
      marketplace: this.mp,
      baseURL: STOCKS_URL,
      headers: async () => {
        const h = await tokenService.getActiveHeaders('wb', 'suppliers');
        if (h) return h;
        const token = mpCredentialsLoader.get().wb?.token ?? '';
        return { Authorization: `Bearer ${token}` };
      },
    });
  }

  /** Fetch yesterday's orders + today's stocks. Returns the row counts. */
  async fetchAndSave(): Promise<{ orders: number; stocks: number }> {
    const orders = await this.fetchOrders();
    const stocks = await this.fetchStocks();
    log.info({ orders, stocks }, 'WB fetch complete');
    return { orders, stocks };
  }

  private async fetchOrders(): Promise<number> {
    // WB statistics API expects a date range; we pull the last 24h.
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 3600 * 1000);
    const body = {
      dateFrom: start.toISOString(),
      dateTo: end.toISOString(),
    };
    const res = await this.ordersClient.post<WbOrder[]>('/api/v1/supplier/orders', body);
    const rows: MpUpsertRow[] = (Array.isArray(res) ? res : []).map((o) => ({
      id: String(o.odid ?? o.barCode),
      date_key: o.createdAt?.slice(0, 10),
      sku: String(o.barCode ?? ''),
      body: o as Record<string, unknown>,
    }));
    return mpRepository.upsertMany(this.mp, 'orders', rows);
  }

  private async fetchStocks(): Promise<number> {
    const today = new Date().toISOString().slice(0, 10);
    const res = await this.stocksClient.get<{ stocks?: WbStock[] }>('/api/v2/stocks', { date: today });
    const list = res.stocks ?? [];
    const rows: MpUpsertRow[] = list.map((s) => ({
      id: String(s.barcode),
      date_key: today,
      sku: String(s.barcode),
      body: s as Record<string, unknown>,
    }));
    return mpRepository.upsertMany(this.mp, 'stocks', rows);
  }
}

export const wbAdapter = new WbAdapter();
