/**
 * SchedulerService — dynamic cron on top of `node-cron`.
 *
 *  - On `start()`, loads every active row from `schedules` and registers it
 *    with node-cron. The cron callback enqueues a job into the queue — the
 *    actual work runs in the WorkerPool.
 *  - `upsert(taskName, cron, payload, isActive)` updates the DB and live cron
 *    entry in one step — no restart needed.
 *  - `runNow(taskName)` enqueues a one-off job immediately (used by the admin
 *    "Run now" button).
 *  - `stop()` clears every registered task.
 *
 * The schedule -> task-name mapping is intentional: the scheduler never runs
 * business logic itself, it only feeds the queue. This keeps "how often" and
 * "what does it do" cleanly separated.
 */
import cron from 'node-cron';
import { postgres } from '../../database/PostgresManager.js';
import { queueService } from '../queue/QueueService.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('SchedulerService');

interface ScheduleRow {
  id: string;
  task_name: string;
  cron_expression: string;
  is_active: boolean;
  payload: unknown;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
}

export class SchedulerService {
  private tasks = new Map<string, cron.ScheduledTask>();
  private loaded = false;

  start(): void {
    this.reload().catch((err) => {
      log.error({ err }, 'scheduler load failed');
    });
    this.loaded = true;
    log.info('scheduler started');
  }

  async stop(): Promise<void> {
    for (const [name, task] of this.tasks) {
      task.stop();
      log.debug({ name }, 'stopped cron task');
    }
    this.tasks.clear();
    this.loaded = false;
    log.info('scheduler stopped');
  }

  isRunning(): boolean {
    return this.loaded;
  }

  /** Re-read every active schedule from the DB and (re)register it. */
  async reload(): Promise<void> {
    const rows = await postgres.many<ScheduleRow>(
      'SELECT id, task_name, cron_expression, is_active, payload FROM schedules',
    );
    // Stop tasks whose schedule was removed or deactivated.
    for (const [name, task] of this.tasks) {
      const row = rows.find((r) => r.task_name === name);
      if (!row || !row.is_active) {
        task.stop();
        this.tasks.delete(name);
      }
    }
    // Register/refresh the rest.
    for (const row of rows) {
      if (!row.is_active) continue;
      if (!cron.validate(row.cron_expression)) {
        log.warn({ task: row.task_name, expr: row.cron_expression }, 'invalid cron expression — skipping');
        continue;
      }
      if (this.tasks.has(row.task_name)) {
        this.tasks.get(row.task_name)!.stop();
      }
      const task = cron.schedule(row.cron_expression, () => {
        void this.enqueue(row.task_name, row.payload).catch((err) => {
          log.error({ err, task: row.task_name }, 'cron enqueue failed');
        });
      });
      this.tasks.set(row.task_name, task);
      log.debug({ task: row.task_name, expr: row.cron_expression }, 'cron registered');
    }
  }

  /** Add or update a schedule; live-cron is updated to match. */
  async upsert(
    taskName: string,
    cronExpression: string,
    payload: unknown = {},
    isActive = true,
  ): Promise<void> {
    if (!cron.validate(cronExpression)) {
      throw new Error(`invalid cron expression: ${cronExpression}`);
    }
    await postgres.query(
      `
      INSERT INTO schedules (task_name, cron_expression, is_active, payload, updated_at)
      VALUES ($1, $2, $3, $4, now())
      ON CONFLICT (task_name) DO UPDATE
        SET cron_expression = EXCLUDED.cron_expression,
            is_active       = EXCLUDED.is_active,
            payload         = EXCLUDED.payload,
            updated_at      = now()
      `,
      [taskName, cronExpression, isActive, JSON.stringify(payload)],
    );
    await this.reload();
    log.info({ taskName, cronExpression, isActive }, 'schedule upserted');
  }

  /** Toggle a schedule on/off by task name. */
  async setActive(taskName: string, isActive: boolean): Promise<void> {
    await postgres.query(
      'UPDATE schedules SET is_active = $2, updated_at = now() WHERE task_name = $1',
      [taskName, isActive],
    );
    await this.reload();
  }

  /** Enqueue one immediate run of a schedule. */
  async runNow(taskName: string): Promise<string> {
    const row = await postgres.one<{ payload: unknown }>(
      'SELECT payload FROM schedules WHERE task_name = $1',
      [taskName],
    );
    if (!row) throw new Error(`unknown schedule: ${taskName}`);
    const id = await this.enqueue(taskName, row.payload);
    await postgres.query(
      'UPDATE schedules SET last_run_at = now(), last_status = $2 WHERE task_name = $1',
      [taskName, 'QUEUED'],
    );
    return id;
  }

  /** List every schedule — for the admin panel. */
  async list(): Promise<ScheduleRow[]> {
    return postgres.many<ScheduleRow>(
      'SELECT id, task_name, cron_expression, is_active, payload, last_run_at, last_status, last_error FROM schedules ORDER BY task_name',
    );
  }

  private async enqueue(taskName: string, payload: unknown): Promise<string> {
    return queueService.enqueue(taskName, payload);
  }
}

export const schedulerService = new SchedulerService();
