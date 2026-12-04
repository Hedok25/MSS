/**
 * Prometheus metrics route — GET /api/v1/metrics.
 *
 * Public (no auth) so Prometheus can scrape without credentials. The endpoint
 * is rate-limited globally by the gateway's rate-limit plugin.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { renderMetrics } from '../../core/metrics/index.js';

export const metricsRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/api/v1/metrics', async (_req, reply) => {
    const body = await renderMetrics();
    reply.type('text/plain; version=0.0.4; charset=utf-8').send(body);
  });
  done();
};
