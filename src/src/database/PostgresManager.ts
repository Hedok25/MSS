/**
 * PostgresManager — single pg.Pool for the whole process.
 *
 * Design notes:
 *  - One pool only (the app is a single writer). Workers re-use the same
 *    connection params but create their own client for long-running tasks.
 *  - Helpers `query`, `transaction`, `one`, `manyOrNone` remove boilerplate
 *    while keeping raw SQL (no ORM) — every query lives in the caller.
 *  - SSL is opt-in (use `?sslmode=require` or set PG_SSL=true).
 */
import pg from 'pg';
import { config } from '../config/index.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('PostgresManager');

export interface SslConfig {
  rejectUnauthorized?: boolean;
}

export class PostgresManager {
  private pool: pg.Pool;

  constructor() {
    const ssl = config.PG_SSL
      ? { rejectUnauthorized: config.PG_SSL_REJECT_UNAUTHORIZED }
      : undefined;

    this.pool = new pg.Pool({
      host: config.PG_HOST,
      port: config.PG_PORT,
      database: config.PG_DATABASE,
      user: config.PG_USER,
      password: config.PG_PASSWORD,
      max: config.PG_POOL_MAX,
      connectionTimeoutMillis: config.PG_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: 30_000,
      ssl,
      application_name: 'mp-service',
    });

    this.pool.on('error', (err) => {
      log.error({ err }, 'idle client error in pg pool');
    });

    log.info(
      {
        host: config.PG_HOST,
        port: config.PG_PORT,
        db: config.PG_DATABASE,
        max: config.PG_POOL_MAX,
        ssl: !!ssl,
      },
      'pg pool initialised',
    );
  }

  /** Run a parameterised query and return the result. */
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<T>> {
    return this.pool.query<T>(text, params as unknown[]);
  }

  /** Return the first row of a query, or null. */
  async one<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<T | null> {
    const res = await this.query<T>(text, params);
    return res.rows[0] ?? null;
  }

  /** Return all rows (empty array when none). */
  async many<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<T[]> {
    const res = await this.query<T>(text, params);
    return res.rows;
  }

  /**
   * Run `fn` inside a transaction. Acquires a single client, BEGINs, commits on
   * success and rolls back on error. The client is always released.
   */
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Acquire a raw client for streaming or long-lived work. */
  async connect(): Promise<pg.PoolClient> {
    return this.pool.connect();
  }

  async end(): Promise<void> {
    await this.pool.end();
    log.info('pg pool closed');
  }
}

// Singleton for the process.
export const postgres = new PostgresManager();
