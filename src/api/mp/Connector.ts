/**
 * MarketplaceConnector — the common contract every marketplace integration
 * implements (Variant C of the connectors architecture).
 *
 * The registry is keyed by a string `id`, so new MPs plug in without touching
 * the hardcoded `MARKETPLACES` union or the access-control lists. The 3
 * built-in connectors (wb/ozon/yandex) keep their existing internals and simply
 * implement this interface; new connectors should extend `BaseConnector` for
 * shared HTTP/credential/persistence plumbing.
 *
 * Lifecycle of a connector:
 *  - registered once at boot in `src/api/mp/connectors.ts`
 *  - its `mp:<id>:fetch` queue task is auto-registered by `TaskRegistry`
 *  - listed by `GET /api/v1/admin/connectors` for the admin UI
 *  - its `credentialKeys` are stored in `encrypted_secrets` (key `<id>:<field>`)
 */
export interface FetchResult {
  orders: number;
  stocks: number;
}

export interface MarketplaceConnector {
  /**
   * Stable lowercase id. Matches the built-in `Marketplace` value for wb/ozon/
   * yandex; arbitrary (e.g. 'kolibri') for new MPs. Used as:
   *   - the `marketplace` value in `user_shop_access`
   *   - the `<id>` in the `mp:<id>:fetch` task name
   *   - the `marketplace` tag in `mp_errors`
   * Must match `^[a-z][a-z0-9_-]*$` (enforced by the DB CHECK after migration 009).
   */
  readonly id: string;

  /** Human-readable name for the admin UI dropdowns. */
  readonly label: string;

  /**
   * `encrypted_secrets` keys this connector needs, e.g. ['wb:token']. Exposed
   * via GET /api/v1/admin/connectors so a future credentials UI can render the
   * right fields per connector.
   */
  readonly credentialKeys: readonly string[];

  /** Fetch + persist. Called by the `mp:<id>:fetch` queue task. */
  fetchAndSave(): Promise<FetchResult>;
}
