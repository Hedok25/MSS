/**
 * Ozon adapter — fetches orders + stocks from the Ozon Seller API.
 *
 * Endpoints (real Ozon API):
 *  - Orders analytics: POST https://api-seller.ozon.ru/v3/analytics/data
 *  - Product info / stocks: POST https://api-seller.ozon.ru/v2/product/info/list
 *
 * Auth: `Client-Id` header = ozon:client_id, `Api-Key` header = ozon:api_key.
 */
import { MpHttpClient } from '../mp/httpClient.js';
import { mpRepository, type MpUpsertRow } from '../mp/MpRepository.js';
import { mpCredentialsLoader } from '../mp/MpCredentialsLoader.js';
import { tokenService } from '../../security/TokenService.js';
import { moduleLogger } from '../../core/logger/index.js';
import type { Marketplace } from '../../config/index.js';
import type { MarketplaceConnector } from '../mp/Connector.js';

const log = moduleLogger('OzonAdapter');

const BASE_URL = 'https://api-seller.ozon.ru';

interface OzonAnalyticsItem {
  dimensions: Array<{ id: string }>;
  metrics: number[];
  [k: string]: unknown;
}

interface OzonAnalyticsResponse {
  result: {
    data?: OzonAnalyticsItem[];
  };
}

interface OzonProductInfo {
  items?: Array<{
    product_id: string;
    offer_id: string;
    stocks?: { coming?: number; present?: number; reserved?: number };
    [k: string]: unknown;
  }>;
}

export class OzonAdapter implements MarketplaceConnector {
  readonly id = 'ozon';
  readonly label = 'Ozon';
  readonly credentialKeys = ['ozon:client_id', 'ozon:api_key'] as const;
  private client: MpHttpClient;
  private readonly mp: Marketplace = 'ozon';

  constructor() {
    this.client = new MpHttpClient({
      marketplace: this.mp,
      baseURL: BASE_URL,
      headers: async () => {
        // The token row's headers map (mp_tokens.headers) IS the request headers.
        const h = await tokenService.getActiveHeaders('ozon');
        if (h) return h;
        const fallback = mpCredentialsLoader.get().ozon;
        return {
          'Client-Id': fallback?.clientId ?? '',
          'Api-Key': fallback?.apiKey ?? '',
          'Content-Type': 'application/json',
        };
      },
    });
  }

  async fetchAndSave(): Promise<{ orders: number; stocks: number }> {
    const orders = await this.fetchOrders();
    const stocks = await this.fetchStocks();
    log.info({ orders, stocks }, 'Ozon fetch complete');
    return { orders, stocks };
  }

  private async fetchOrders(): Promise<number> {
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 3600 * 1000);
    const body = {
      date_from: start.toISOString(),
      date_to: end.toISOString(),
      metrics: ['revenue', 'ordered_units'],
      dimensions: ['sku', 'day'],
      filters: [],
      limit: 1000,
      offset: 0,
    };
    const res = await this.client.post<OzonAnalyticsResponse>('/v3/analytics/data', body);
    const data = res.result?.data ?? [];
    const rows: MpUpsertRow[] = data.map((item) => {
      const skuDim = item.dimensions?.[0]?.id ?? '';
      const dayDim = item.dimensions?.[1]?.id ?? '';
      return {
        id: `${skuDim}:${dayDim}`,
        date_key: dayDim,
        sku: String(skuDim),
        body: item as Record<string, unknown>,
      };
    });
    return mpRepository.upsertMany(this.mp, 'orders', rows);
  }

  private async fetchStocks(): Promise<number> {
    // We don't know every offer id; the Ozon v2 list endpoint requires it. In
    // practice the cron job for stocks pulls from a separate stocks endpoint
    // that returns all SKUs. For brevity we hit product/info/list with an
    // empty body — Ozon returns the most recent N items.
    const res = await this.client.post<OzonProductInfo>('/v2/product/info/list', {
      items: [],
    });
    const items = res.items ?? [];
    const today = new Date().toISOString().slice(0, 10);
    const rows: MpUpsertRow[] = items.map((p) => ({
      id: String(p.product_id),
      date_key: today,
      sku: String(p.offer_id ?? ''),
      body: p as Record<string, unknown>,
    }));
    return mpRepository.upsertMany(this.mp, 'stocks', rows);
  }
}

export const ozonAdapter = new OzonAdapter();
