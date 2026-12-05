/**
 * Admin routes for schedules — list, update cron, toggle, run-now.
 *
 * All endpoints require the `manage_schedules` permission (OWNER by default).
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { schedulerService } from '../../core/scheduler/SchedulerService.js';
import { rbac } from '../../security/RbacMiddleware.js';

const updateSchema = z.object({
  cron_expression: z.string().min(1),
  is_active: z.boolean().optional(),
  payload: z.record(z.unknown()).optional(),
});

const toggleSchema = z.object({ is_active: z.boolean() });

export const adminSchedulesRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get(
    '/api/v1/admin/schedules',
    { preHandler: rbac({ permission: 'manage_schedules' }) },
    async (_req, reply) => {
      const data = await schedulerService.list();
      return reply.send({ data });
    },
  );

  app.put(
    '/api/v1/admin/schedules/:task_name',
    { preHandler: rbac({ permission: 'manage_schedules' }) },
    async (req, reply) => {
      const task_name = (req.params as { task_name: string }).task_name;
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
      }
      try {
        await schedulerService.upsert(
          task_name,
          parsed.data.cron_expression,
          parsed.data.payload ?? {},
          parsed.data.is_active ?? true,
        );
        return reply.send({ ok: true });
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : 'invalid' });
      }
    },
  );

  app.patch(
    '/api/v1/admin/schedules/:task_name/toggle',
    { preHandler: rbac({ permission: 'manage_schedules' }) },
    async (req, reply) => {
      const task_name = (req.params as { task_name: string }).task_name;
      const parsed = toggleSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
      }
      await schedulerService.setActive(task_name, parsed.data.is_active);
      return reply.send({ ok: true });
    },
  );

  app.post(
    '/api/v1/admin/schedules/:task_name/run',
    { preHandler: rbac({ permission: 'manage_schedules' }) },
    async (req, reply) => {
      const task_name = (req.params as { task_name: string }).task_name;
      try {
        const id = await schedulerService.runNow(task_name);
        return reply.send({ ok: true, job_id: id });
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : 'not_found' });
      }
    },
  );

  // Queue stats — for the dashboard widget.
  app.get(
    '/api/v1/admin/queue/stats',
    { preHandler: rbac({ permission: 'manage_schedules' }) },
    async (_req, reply) => {
      const { queueService } = await import('../../core/queue/QueueService.js');
      const stats = await queueService.stats();
      return reply.send(stats);
    },
  );

  done();
};
