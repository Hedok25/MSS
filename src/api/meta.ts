/**
 * metaRoutes — public (no auth) project metadata for the SPA.
 *
 * `GET /api/v1/meta` → { project_name, project_id }. Used by the login page and
 * the sidebar header so each subdivision sees its own project name (env-driven,
 * PROJECT_NAME) without a rebuild.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { config } from '../config/index.js';

export const metaRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/api/v1/meta', async (_req, reply) => {
    return reply.send({
      project_name: config.PROJECT_NAME,
      project_id: config.PROJECT_ID,
    });
  });
  done();
};
