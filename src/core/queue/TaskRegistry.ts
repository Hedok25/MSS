/**
 * TaskRegistry — wires task names to handlers and registers them with the
 * WorkerPool. Called once at boot.
 *
 * Task names match the seeded schedules so the scheduler's `cron` callback
 * (`enqueue(taskName, payload)`) and the worker's `claim()` find a matching
 * handler.
 *
 *  - mp:<mp>:fetch        → call adapter.fetchAndSave()
 *  - agg:sales|stocks|finance → aggregator
 *  - replication:refresh  → ReplicationService.fullRefresh()
 *  - backup:daily         → BackupService.backup()
 *  - google:sync          → GoogleSheetsService.syncKpis()
 *  - queue:release-stuck  → QueueService.releaseStuckTasks() (internal hygiene)
 */
import { workerPool, type TaskHandler } from '../queue/WorkerPool.js';
import { queueService } from '../queue/QueueService.js';
import { wbAdapter } from '../../api/wb/adapter.js';
import { ozonAdapter } from '../../api/ozon/adapter.js';
import { yandexAdapter } from '../../api/yandex/adapter.js';
import { aggregatorService } from '../AggregatorService.js';
import { replicationService } from '../../replication/ReplicationService.js';
import { backupService } from '../backup/BackupService.js';
import { googleSheetsService } from '../google/GoogleSheetsService.js';
import { mpFetchTotal, mpFetchDurationMs } from '../metrics/index.js';
import { moduleLogger } from '../logger/index.js';
import type { Marketplace } from '../../config/index.js';

const log = moduleLogger('TaskRegistry');

const handlers: Record<string, TaskHandler> = {
  'mp:wb:fetch': async (_payload) => {
    return timedFetch('wb', () => wbAdapter.fetchAndSave());
  },
  'mp:ozon:fetch': async (_payload) => {
    return timedFetch('ozon', () => ozonAdapter.fetchAndSave());
  },
  'mp:yandex:fetch': async (_payload) => {
    return timedFetch('yandex', () => yandexAdapter.fetchAndSave());
  },
  'agg:sales': async () => aggregatorService.aggregateSales(30),
  'agg:stocks': async () => aggregatorService.aggregateStocks(),
  'agg:finance': async () => aggregatorService.aggregateFinance(30),
  'replication:refresh': async () => replicationService.fullRefresh(),
  'backup:daily': async () => backupService.backup(),
  'google:sync': async () => googleSheetsService.syncKpis(30),
  'queue:release-stuck': async () => queueService.releaseStuckTasks(),
};

async function timedFetch(mp: Marketplace, fn: () => Promise<unknown>): Promise<unknown> {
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
    workerPool.register(name, handler);
  }
  log.info({ count: Object.keys(handlers).length }, 'tasks registered');
}
