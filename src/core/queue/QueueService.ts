/**
 * QueueService — Postgres-backed job queue.
 *
 *  - enqueue(task, payload, options)  — insert a PENDING row.
 *  - claim(workerId)                  — atomically grab the oldest pending row
 *    using `FOR UPDATE SKIP LOCKED`. The row is marked RUNNING with a
 *    `locked_until` lease so a crashed worker's job is eventually re-queued.
 *  - complete(jobId, err?)             — mark DONE (or FAILED on exhausted
 *    retries; otherwise bump attempts and reset to PENDING).
 *  - releaseStuckTasks()               — periodically re-queue RUNNING jobs
 *    whose lease has expired (called by the scheduler).
 *
 * No external library: every primitive is plain SQL on `job_queue`.
 */
import { postgres } from '../../database/PostgresManager.js';
import { moduleLogger } from '../logger/index.js';
import type { JobRow } from '../../shared/types.js';

const log = moduleLogger('QueueService');

const LEASE_SECONDS = 300; // a worker gets 5 minutes before its job is re-queued

interface ClaimedRow extends JobRow { }

export interface EnqueueOptions {
  scheduledAt?: Date;
  maxAttempts?: number;
}

export class QueueService {
  async enqueue(taskName: string, payload: unknown, opts: EnqueueOptions = {}): Promise<string> {
    const row = await postgres.one<{ id: string }>(
      `
      INSERT INTO job_queue (task_name, payload, status, scheduled_at, max_attempts)
      VALUES ($1, $2, 'PENDING', $3, $4)
      RETURNING id
      `,
      [
        taskName,
        JSON.stringify(payload ?? {}),
        opts.scheduledAt ?? new Date(),
        opts.maxAttempts ?? 5,
      ],
    );
    if (!row) throw new Error('enqueue failed');
    log.debug({ taskName, id: row.id }, 'job enqueued');
    return row.id;
  }

  /**
   * Atomically claim the next pending job. Returns null when the queue is
   * empty. The row is locked for the duration of the transaction; SKIP LOCKED
   * means concurrent workers do not block each other.
   */
  async claim(workerId: string): Promise<ClaimedRow | null> {
    return postgres.transaction(async (client) => {
      const res = await client.query<ClaimedRow>(
        `
        UPDATE job_queue
           SET status       = 'RUNNING',
               attempts     = attempts + 1,
               started_at   = now(),
               locked_by    = $1,
               locked_until = now() + ($2 || ' seconds')::interval
          FROM (
            SELECT id FROM job_queue
             WHERE status = 'PENDING'
               AND scheduled_at <= now()
             ORDER BY id
             FOR UPDATE SKIP LOCKED
             LIMIT 1
          ) AS picked
         WHERE job_queue.id = picked.id
         RETURNING job_queue.*
        `,
        [workerId, String(LEASE_SECONDS)],
      );
      return res.rows[0] ?? null;
    });
  }

  /**
   * Mark a job DONE, or FAILED if attempts exceeded. On a final outcome (DONE or
   * fully-exhausted FAILED) the result is mirrored onto the owning schedule row
   * (last_run_at / last_status / last_error) so the admin panel can show the
   * last run + a success/fail badge and the crash reason. Transient retries
   * (status='PENDING' after a non-final failure) do NOT flip the schedule.
   */
  async complete(jobId: string, error?: string | null): Promise<void> {
    if (error) {
      const res = await postgres.query<{ status: string; task_name: string }>(
        `
        UPDATE job_queue
           SET status      = CASE WHEN attempts >= max_attempts THEN 'FAILED' ELSE 'PENDING' END,
               error       = $2,
               finished_at = now(),
               locked_by   = NULL,
               locked_until = NULL
         WHERE id = $1
         RETURNING status, task_name
        `,
        [jobId, error],
      );
      const row = res.rows[0];
      if (row?.status === 'FAILED') {
        // Move to dead-letter when fully exhausted.
        await postgres.query(
          `
          INSERT INTO job_dead_letter (task_name, payload, attempts, error, original_id)
          SELECT task_name, payload, attempts, error, id
            FROM job_queue
           WHERE id = $1 AND status = 'FAILED'
          ON CONFLICT DO NOTHING
          `,
          [jobId],
        );
        // Task 1 — persist the crash onto the schedule so it's visible in the UI.
        await this.markSchedule(row.task_name, 'FAILED', error);
        log.warn({ jobId, error, task_name: row.task_name }, 'job failed');
      } else {
        log.warn({ jobId, error, task_name: row?.task_name }, 'job failed - will retry');
      }
    } else {
      const res = await postgres.query<{ task_name: string }>(
        `
        UPDATE job_queue
           SET status = 'DONE', error = NULL, finished_at = now(),
               locked_by = NULL, locked_until = NULL
         WHERE id = $1
         RETURNING task_name
        `,
        [jobId],
      );
      const row = res.rows[0];
      if (row) await this.markSchedule(row.task_name, 'DONE', null);
      log.debug({ jobId, task_name: row?.task_name }, 'job done');
    }
  }

  /**
   * Mirror a job's final outcome onto its owning schedule row (Tasks 1 + 2):
   * last_run_at, last_status (DONE/FAILED) and last_error. No-op when the
   * task_name has no schedule row (e.g. internal `queue:release-stuck`).
   */
  private async markSchedule(taskName: string, status: 'DONE' | 'FAILED', error: string | null): Promise<void> {
    await postgres.query(
      `UPDATE schedules
          SET last_run_at = now(),
              last_status = $2,
              last_error  = $3,
              updated_at  = now()
        WHERE task_name = $1`,
      [taskName, status, error],
    );
  }

  /**
   * Re-queue any RUNNING job whose lease has expired. Run this on a schedule
   * so a crashed worker's task does not stay stuck.
   */
  async releaseStuckTasks(): Promise<number> {
    const res = await postgres.query(
      `
      UPDATE job_queue
         SET status = 'PENDING', locked_by = NULL, locked_until = NULL
       WHERE status = 'RUNNING'
         AND locked_until < now()
      RETURNING id
      `,
    );
    const count = res.rowCount ?? 0;
    if (count > 0) {
      log.warn({ count }, 'released stuck jobs');
    }
    return count;
  }

  /** Inspect the queue — used by the admin panel. */
  async stats(): Promise<{ pending: number; running: number; failed: number; done: number }> {
    const rows = await postgres.many<{ status: string; c: string }>(
      `SELECT status, count(*)::text AS c FROM job_queue GROUP BY status`,
    );
    const out = { pending: 0, running: 0, failed: 0, done: 0 };
    for (const r of rows) {
      if (r.status === 'PENDING') out.pending = Number(r.c);
      else if (r.status === 'RUNNING') out.running = Number(r.c);
      else if (r.status === 'FAILED') out.failed = Number(r.c);
      else if (r.status === 'DONE') out.done = Number(r.c);
    }
    return out;
  }
}

export const queueService = new QueueService();
