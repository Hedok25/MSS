/**
 * Metrics — prom-client gauges & counters exposed at GET /api/v1/metrics.
 *
 *  - process_* defaults come from prom-client's defaultMetrics().
 *  - mp_service_* custom metrics: queue depth, replication lag, fetch counts.
 *
 * The Fastify route is registered by the gateway's route list; this module
 * only owns the registry and the collectors.
 */
import { Registry, collectDefaultMetrics, Gauge, Counter } from 'prom-client';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('metrics');

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });

export const queueDepth = new Gauge({
  name: 'mp_service_queue_depth',
  help: 'Number of jobs in each queue status',
  labelNames: ['status'],
  registers: [metricsRegistry],
});

export const replicationLag = new Gauge({
  name: 'mp_service_replication_lag',
  help: 'Number of unapplied outbox rows',
  registers: [metricsRegistry],
});

export const mpFetchTotal = new Counter({
  name: 'mp_service_fetch_total',
  help: 'Marketplace fetch calls',
  labelNames: ['marketplace', 'result'],
  registers: [metricsRegistry],
});

export const mpFetchDurationMs = new Gauge({
  name: 'mp_service_fetch_duration_ms',
  help: 'Duration of the last marketplace fetch in ms',
  labelNames: ['marketplace'],
  registers: [metricsRegistry],
});

/** Format the registry as Prometheus text — used by the route handler. */
export async function renderMetrics(): Promise<string> {
  return metricsRegistry.metrics();
}

log.info('prometheus metrics registered');
