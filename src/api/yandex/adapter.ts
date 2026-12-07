/**
 * Yandex Market adapter — fetches orders + offers/stocks from the Partner API.
 *
 * Endpoints (real Yandex Market Partner API):
 *  - Orders: GET https://api.partner.market.yandex.ru/v2/campaigns/{campaignId}/orders
 *  - Offers: GET https://api.partner.market.yandex.ru/v2/campaigns/{campaignId}/offers
 *
 * Auth: bearer token = `yandex:token`. campaignId comes from `yandex:campaign_id`.
 */
import { MpHttpClient } from '../mp/httpClient.js';
import { mpRepository, type MpUpsertRow } from '../mp/MpRepository.js';
import { mpCredentialsLoader } from '../mp/MpCredentialsLoader.js';
import { tokenService } from '../../security/TokenService.js';
import { moduleLogger } from '../../core/logger/index.js';
import type { Marketplace } from '../../config/index.js';
import type { MarketplaceConnector } from '../mp/Connector.js';

const log = moduleLogger('YandexAdapter');

const BASE_URL = 'https://api.partner.market.yandex.ru';

interface YaOrder {
  id: string;
  creationDate?: string;
  items?: Array<{ offerId?: string; shopSku?: string }>;
  [k: string]: unknown;
}

interface YaOrdersResponse {
  orders?: YaOrder[];
}

interface YaOffer {
  offerId?: string;
  shopSku?: string;
  [k: string]: unknown;
}

interface YaOffersResponse {
  offers?: YaOffer[];
}

export class YandexAdapter implements MarketplaceConnector {
  readonly id = 'yandex';
  readonly label = 'Yandex Market';
  readonly credentialKeys = ['yandex:campaign_id', 'yandex:token'] as const;
  private client: MpHttpClient;
  private readonly mp: Marketplace = 'yandex';

  constructor() {
    this.client = new MpHttpClient({
      marketplace: this.mp,
      baseURL: BASE_URL,
      headers: async () => {
        // The token row's headers map (mp_tokens.headers) IS the request headers.
        const h = await tokenService.getActiveHeaders('yandex');
        if (h) return h;
        const token = mpCredentialsLoader.get().yandex?.token ?? '';
        return {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        };
      },
    });
  }

  private async campaignId(): Promise<string> {
    // campaign_id lives in the token's headers map as a non-header param.
    const h = await tokenService.getActiveHeaders('yandex');
    return h?.campaign_id ?? mpCredentialsLoader.get().yandex?.campaignId ?? '';
  }

  async fetchAndSave(): Promise<{ orders: number; stocks: number }> {
    const orders = await this.fetchOrders();
    const stocks = await this.fetchStocks();
    log.info({ orders, stocks }, 'Yandex fetch complete');
    return { orders, stocks };
  }

  private async fetchOrders(): Promise<number> {
    const cid = await this.campaignId();
    if (!cid) return 0;
    const res = await this.client.get<YaOrdersResponse>(
      `/v2/campaigns/${cid}/orders`,
      { limit: 50 },
    );
    const orders = res.orders ?? [];
    const rows: MpUpsertRow[] = orders.map((o) => {
      const firstSku = o.items?.[0]?.shopSku ?? o.items?.[0]?.offerId ?? '';
      return {
        id: String(o.id),
        date_key: o.creationDate?.slice(0, 10),
        sku: String(firstSku),
        body: o as Record<string, unknown>,
      };
    });
    return mpRepository.upsertMany(this.mp, 'orders', rows);
  }

  private async fetchStocks(): Promise<number> {
    const cid = await this.campaignId();
    if (!cid) return 0;
    const res = await this.client.get<YaOffersResponse>(
      `/v2/campaigns/${cid}/offers`,
    );
    const offers = res.offers ?? [];
    const today = new Date().toISOString().slice(0, 10);
    const rows: MpUpsertRow[] = offers.map((o) => ({
      id: String(o.shopSku ?? o.offerId ?? ''),
      date_key: today,
      sku: String(o.shopSku ?? o.offerId ?? ''),
      body: o as Record<string, unknown>,
    }));
    return mpRepository.upsertMany(this.mp, 'stocks', rows);
  }
}

export const yandexAdapter = new YandexAdapter();
