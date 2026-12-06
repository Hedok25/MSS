/**
 * Connector wiring — registers every marketplace connector with the registry
 * at module load. Importing `connectorRegistry` from here guarantees the
 * built-ins are registered.
 *
 * To add a new MP:
 *   1. create `src/api/<mp>/adapter.ts` implementing MarketplaceConnector
 *      (extend BaseConnector for shared HTTP/creds/upsert plumbing)
 *   2. add a migration creating `mp_<mp>_orders` / `mp_<mp>_stocks` +
 *      `table_registry` rows (see 006_mp_tables.sql)
 *   3. import + register it here
 * Everything else (queue task `mp:<mp>:fetch`, admin UI list, access-control
 * dropdown, full-access visibility) picks it up automatically.
 */
import { connectorRegistry } from './ConnectorRegistry.js';
import { wbAdapter } from '../wb/adapter.js';
import { ozonAdapter } from '../ozon/adapter.js';
import { yandexAdapter } from '../yandex/adapter.js';

connectorRegistry.register(wbAdapter);
connectorRegistry.register(ozonAdapter);
connectorRegistry.register(yandexAdapter);

export { connectorRegistry } from './ConnectorRegistry.js';
