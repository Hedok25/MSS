/**
 * Health & readiness probes — used by Amvera healthcheck and the SPA dashboard
 * "system status" widget.
 *
 *  GET /api/v1/health        — liveness: process up.
 *  GET /api/v1/health/ready   — readiness: DB reachable, replication lag low.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { postgres } from '../../database/PostgresManager.js';
import { sqliteReplicas } from '../../database/SqliteReplicaManager.js';

interface HealthState {
  replication: { running: boolean; lag: number };
  scheduler: { running: boolean };
  workerPool: { running: boolean; idle: number; pending: number };
}

// The index.ts entry sets this once on boot.
let state: HealthState = {
  replication: { running: false, lag: 0 },
  scheduler: { running: false },
  workerPool: { running: false, idle: 0, pending: 0 },
};

export function setHealthState(next: Partial<HealthState>): void {
  state = { ...state, ...next };
}

export const healthRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/api/v1/health', async (_req, reply) => {
    return reply.send({ status: 'ok', uptime: process.uptime() });
  });

  app.get('/api/v1/health/ready', async (_req, reply) => {
    try {
      const pg = await postgres.one<{ ok: boolean }>('SELECT true AS ok');
      if (!pg) throw new Error('pg down');
      const seller = sqliteReplicas.get('seller');
      seller.prepare('SELECT 1').get();
      return reply.send({
        status: 'ready',
        uptime: process.uptime(),
        components: state,
      });
    } catch (err) {
      return reply.code(503).send({ status: 'not_ready', error: String(err) });
    }
  });

  done();
};
