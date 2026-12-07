/**
 * TaskRegistry — wires task names to handlers and registers them with the
 * WorkerPool. Called once at boot.
 *
 * MP fetch tasks are registered DYNAMICALLY from the connector registry: for
 * each connector `c`, `mp:<c.id>:fetch` → `c.fetchAndSave()`. Adding a new
 * marketplace connector (registered in src/api/mp/connectors.ts) automatically
 * makes its fetch task available — no edit needed here.
 *
 *  - mp:<id>:fetch          → connector.fetchAndSave()   (dynamic, per connector)
 *  - agg:sales|stocks|finance → aggregator
 *  - replication:refresh    → ReplicationService.fullRefresh()
 *  - backup:daily           → BackupService.backup()
 *  - google:sync            → GoogleSheetsService.syncKpis()
 *  - queue:release-stuck    → QueueService.releaseStuckTasks() (internal hygiene)
 */
import { workerPool, type TaskHandler } from '../queue/WorkerPool.js';
import { queueService } from '../queue/QueueService.js';
import { connectorRegistry } from '../../api/mp/connectors.js';
import { tokenService } from '../../security/TokenService.js';
import { runWithActor } from '../requestContext.js';
import { aggregatorService } from '../AggregatorService.js';
import { replicationService } from '../../replication/ReplicationService.js';
import { backupService } from '../backup/BackupService.js';
import { googleSheetsService } from '../google/GoogleSheetsService.js';
import { proxyApiLogsSyncService } from '../proxyapi/ProxyApiLogsSyncService.js';
import { mpFetchTotal, mpFetchDurationMs } from '../metrics/index.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('TaskRegistry');

const handlers: Record<string, TaskHandler> = {
  'agg:sales': async () => aggregatorService.aggregateSales(30),
  'agg:stocks': async () => aggregatorService.aggregateStocks(),
  'agg:finance': async () => aggregatorService.aggregateFinance(30),
  'replication:refresh': async () => replicationService.fullRefresh(),
  'backup:daily': async () => backupService.backup(),
  'google:sync': async () => googleSheetsService.syncKpis(30),
  'queue:release-stuck': async () => queueService.releaseStuckTasks(),
  'tokens:check': async () => tokenService.checkAllValidity(),
  // Task 6 — every 5 min: fetch last 500 ProxyAPI logs, clear sheet, write rows.
  'proxyapi:logs-sync': async () => proxyApiLogsSyncService.sync(),
};

async function timedFetch(mp: string, fn: () => Promise<unknown>): Promise<unknown> {
  const start = Date.now();
  try {
    const result = await fn();
    mpFetchTotal.inc({ marketplace: mp, result: 'success' });
    mpFetchDurationMs.set({ marketplace: mp }, Date.now() - start);
    return result;
  } catch (err) {
    mpFetchTotal.inc({ marketplace: mp, result: 'error' });
    mpFetchDurationMs.set({ marketplace: mp }, Date.now() - start);
    throw err;
  }
}

/** Register every task with the worker pool. Idempotent. */
export function registerTasks(): void {
  for (const [name, handler] of Object.entries(handlers)) {
    workerPool.register(
      name,
      (payload, helpers) => runWithActor(`task:${name}`, () => handler(payload, helpers)),
    );
  }
  // MP fetch tasks — one per registered connector, dispatched via the registry
  // so a new marketplace is picked up without editing this file.
  for (const conn of connectorRegistry.list()) {
    const id = conn.id;
    workerPool.register(
      `mp:${id}:fetch`,
      (payload) => runWithActor(`task:mp:${id}:fetch`, () => timedFetch(id, () => conn.fetchAndSave())),
    );
  }
  log.info(
    { fixed: Object.keys(handlers).length, mpFetch: connectorRegistry.list().length },
    'tasks registered',
  );
}
