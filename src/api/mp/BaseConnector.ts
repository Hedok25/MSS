/**
 * BaseConnector — shared plumbing for NEW marketplace connectors.
 *
 * The 3 built-ins (WbAdapter/OzonAdapter/YandexAdapter) predate this base and
 * keep their own internals; new connectors extend this to get, for free:
 *   - an MpHttpClient (proxy + retry + mp_errors logging) via `makeClient()`
 *   - credential loading from `encrypted_secrets` via `loadCreds()`
 *   - persistence upsert into `mp_<id>_<branch>` via `upsert()`
 *
 * A new MP typically overrides only: `buildHeaders()` (auth), the private
 * fetch methods, and `fetchAndSave()`. Persistence requires a registered table:
 * add a migration creating `mp_<id>_orders` / `mp_<id>_stocks` + a
 * `table_registry` row (see 006_mp_tables.sql for the pattern), so
 * `MpRepository.upsertMany` can resolve the table.
 */
import { MpHttpClient } from './httpClient.js';
import { mpRepository, type MpUpsertRow } from './MpRepository.js';
import { cryptoService } from '../../security/CryptoService.js';
import type { MarketplaceConnector, FetchResult } from './Connector.js';

export abstract class BaseConnector implements MarketplaceConnector {
  abstract readonly id: string;
  abstract readonly label: string;
  abstract readonly credentialKeys: readonly string[];

  /** Build a client with the connector's base URL + per-request headers. */
  protected makeClient(baseURL: string): MpHttpClient {
    return new MpHttpClient({
      marketplace: this.id,
      baseURL,
      headers: () => this.buildHeaders(),
    });
  }

  /** Per-request headers — override with auth (bearer token, Client-Id, …). */
  protected buildHeaders(): Record<string, string> {
    return {};
  }

  /** Load this connector's secrets from encrypted_secrets (decrypted). */
  protected async loadCreds(): Promise<Record<string, string>> {
    return cryptoService.loadMany([...this.credentialKeys]);
  }

  /** Upsert rows into mp_<id>_<branch> (requires a registered table). */
  protected async upsert(branch: string, rows: MpUpsertRow[]): Promise<number> {
    return mpRepository.upsertMany(this.id, branch, rows);
  }

  abstract fetchAndSave(): Promise<FetchResult>;
}
