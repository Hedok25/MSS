/**
 * MpCredentialsLoader — loads & decrypts marketplace credentials at boot, then
 * keeps them in process memory only.
 *
 *  - Reads `encrypted_secrets` for `wb:token`, `ozon:client_id`, `ozon:api_key`,
 *    `yandex:campaign_id`, `yandex:token`.
 *  - Falls back to env vars when a secret is not yet persisted (first boot).
 *  - Exposes a typed `getCredentials()` that the adapters call.
 *
 * Tokens never leave the process. The only place they are persisted is the
 * encrypted_secrets table, and only as AES-256-GCM ciphertext.
 */
import { cryptoService } from '../../security/CryptoService.js';
import { config, MARKETPLACES } from '../../config/index.js';
import { moduleLogger } from '../../core/logger/index.js';
import type { MpCredentials } from '../../shared/types.js';
import type { Marketplace } from '../../config/index.js';

const log = moduleLogger('MpCredentialsLoader');

class MpCredentialsLoader {
  private creds: MpCredentials = {
    wb: null,
    ozon: null,
    yandex: null,
  };
  private loaded = false;

  async load(): Promise<MpCredentials> {
    const map = await cryptoService.loadMany([
      'wb:token',
      'ozon:client_id',
      'ozon:api_key',
      'yandex:campaign_id',
      'yandex:token',
    ]);

    const wbToken = map['wb:token'] || config.WB_API_TOKEN;
    const ozonClientId = map['ozon:client_id'] || config.OZON_CLIENT_ID;
    const ozonApiKey = map['ozon:api_key'] || config.OZON_API_KEY;
    const yandexCampaign = map['yandex:campaign_id'] || config.YANDEX_CAMPAIGN_ID;
    const yandexToken = map['yandex:token'] || config.YANDEX_TOKEN;

    this.creds = {
      wb: wbToken ? { token: wbToken } : null,
      ozon: ozonClientId && ozonApiKey ? { clientId: ozonClientId, apiKey: ozonApiKey } : null,
      yandex: yandexCampaign && yandexToken ? { campaignId: yandexCampaign, token: yandexToken } : null,
    };

    for (const mp of MARKETPLACES) {
      const ok = !!this.creds[mp];
      if (!ok) log.warn({ mp }, 'marketplace credentials not configured');
      else log.info({ mp }, 'marketplace credentials loaded');
    }

    this.loaded = true;
    return this.creds;
  }

  get(): MpCredentials {
    if (!this.loaded) throw new Error('MpCredentialsLoader not loaded — call load() at boot');
    return this.creds;
  }

  /** True when the given marketplace has all the credentials it needs. */
  has(mp: Marketplace): boolean {
    return !!this.creds[mp];
  }
}

export const mpCredentialsLoader = new MpCredentialsLoader();
