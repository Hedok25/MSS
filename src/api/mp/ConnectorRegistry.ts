/**
 * ConnectorRegistry — process-wide map of connector id → MarketplaceConnector.
 *
 * Populated at boot by `src/api/mp/connectors.ts`. Consumers:
 *  - `TaskRegistry.registerTasks()` iterates `list()` to register each
 *    `mp:<id>:fetch` task with the worker pool.
 *  - `GET /api/v1/admin/connectors` returns `list()` for the admin UI.
 *  - `seller/routes.ts` `visibleMarketplaces()` uses `ids()` for full-access
 *    users so a new connector is visible without code changes.
 */
import type { MarketplaceConnector } from './Connector.js';

class ConnectorRegistry {
  private map = new Map<string, MarketplaceConnector>();

  /** Register a connector. Throws on duplicate id (a wiring bug, not runtime). */
  register(conn: MarketplaceConnector): void {
    if (this.map.has(conn.id)) {
      throw new Error(`connector already registered: ${conn.id}`);
    }
    this.map.set(conn.id, conn);
  }

  get(id: string): MarketplaceConnector | undefined {
    return this.map.get(id);
  }

  /** All registered connectors (insertion order). */
  list(): readonly MarketplaceConnector[] {
    return [...this.map.values()];
  }

  /** All registered ids — the dynamic "all marketplaces" list. */
  ids(): string[] {
    return [...this.map.keys()];
  }

  has(id: string): boolean {
    return this.map.has(id);
  }
}

export const connectorRegistry = new ConnectorRegistry();
