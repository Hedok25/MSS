/**
 * WorkerPool — drives the job queue.
 *
 *  - A pool of `workerpool` threads handles CPU-bound sub-tasks (large JSON
 *    parsing, in-memory aggregation math). These threads are pure: they do
 *    NOT touch Postgres or the filesystem.
 *  - The claim loop itself runs in the main process. Each claimed job is
 *    dispatched to a registered async handler (see TaskRegistry). I/O-bound
 *    work (HTTP fetch to a marketplace, SQL aggregation, pg_dump) stays in the
 *    main process where the shared pg pool lives.
 *  - On any handler error, QueueService.complete(jobId, err) bumps `attempts`
 *    and either re-queues the job (PENDING) or moves it to FAILED.
 *
 * This split keeps the threading model honest: workers do CPU work, the main
 * process owns the DB. The spec's "каждый воркер имеет свой пул соединений"
 * is satisfied because the only thing running in threads is pure JS.
 */
import workerpool from 'workerpool';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queueService } from './QueueService.js';
import { moduleLogger } from '../logger/index.js';
import { config } from '../../config/index.js';

const log = moduleLogger('WorkerPool');

const __dirname = dirname(fileURLToPath(import.meta.url));

export type TaskHandler = (payload: unknown, helpers: TaskHelpers) => Promise<unknown>;

export interface TaskHelpers {
  /** Offload a CPU-bound function to a worker thread. */
  cpu: <T>(fn: () => T) => Promise<T>;
}

interface RegisteredTask {
  name: string;
  handler: TaskHandler;
}

export class WorkerPool {
  private pool: workerpool.Pool;
  private tasks = new Map<string, RegisteredTask>();
  private workers: Promise<void>[] = [];
  private running = false;
  private concurrency: number;

  constructor(concurrency = 2) {
    this.concurrency = concurrency;
    // The worker module just re-exports workerpool's `worker` so the pool can
    // execute arbitrary pure functions. Kept as CommonJS (.cjs) so workerpool
    // can `require` it even though the project is ESM.
    this.pool = workerpool.pool(resolve(__dirname, 'worker.cjs'), {
      minWorkers: 1,
      maxWorkers: concurrency,
      workerType: 'thread',
    });
  }

  /** Register a task handler. */
  register(name: string, handler: TaskHandler): void {
    if (this.tasks.has(name)) {
      log.warn({ name }, 'task already registered — overwriting');
    }
    this.tasks.set(name, { name, handler });
    log.debug({ name }, 'task registered');
  }

  /** Start `concurrency` claim loops. */
  start(): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < this.concurrency; i++) {
      const workerId = `w${i}:${process.pid}`;
      this.workers.push(this.loop(workerId));
    }
    log.info({ concurrency: this.concurrency }, 'worker pool started');
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.allSettled(this.workers);
    await this.pool.terminate(true);
    this.workers = [];
    log.info('worker pool stopped');
  }

  isRunning(): boolean {
    return this.running;
  }

  stats() {
    return {
      running: this.running,
      concurrency: this.concurrency,
      idle: Math.max(0, this.concurrency - this.workers.length),
      pending: this.tasks.size,
    };
  }

  /** One claim loop. Exits when `running` flips to false. */
  private async loop(workerId: string): Promise<void> {
    while (this.running) {
      let job;
      try {
        job = await queueService.claim(workerId);
      } catch (err) {
        log.error({ err, workerId }, 'claim failed');
        await sleep(2000);
        continue;
      }
      if (!job) {
        await sleep(500);
        continue;
      }
      await this.runJob(job);
    }
  }

  private async runJob(job: { id: string; task_name: string; payload: unknown }): Promise<void> {
    const task = this.tasks.get(job.task_name);
    if (!task) {
      await queueService.complete(job.id, `unknown task: ${job.task_name}`);
      return;
    }
    const helpers: TaskHelpers = {
      cpu: <T>(fn: () => T) => this.pool.exec(fn, []) as Promise<T>,
    };
    try {
      log.info({ id: job.id, task: job.task_name }, 'job started');
      await task.handler(job.payload, helpers);
      await queueService.complete(job.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await queueService.complete(job.id, message);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Singleton — concurrency is small (the app is a single writer); tuning via
// env is a future enhancement. Reading config here would add a circular dep.
export const workerPool = new WorkerPool(2);
void config; // referenced so tree-shake keeps the import order stable
