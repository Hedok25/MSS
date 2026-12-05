/**
 * Migration runner — applies every `*.sql` file in this directory, in lexical
 * order, that has not been recorded in the `migrations` table.
 *
 * Each migration runs inside a transaction; on failure the runner aborts and
 * prints the offending file. Re-running is safe — applied migrations are
 * skipped.
 *
 * Usage: `npm run migrate` (delegates to `tsx src/database/migrate.ts`).
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { postgres } from './PostgresManager.js';
import { moduleLogger } from '../core/logger/index.js';

const log = moduleLogger('migrate');

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, 'migrations');

interface MigrationRow {
  name: string;
}

async function listApplied(): Promise<Set<string>> {
  // Bootstrapping: the migrations table itself is created inline here so the
  // very first run works on an empty database. The 003 migration also creates
  // it (idempotently) so manual runs behave identically.
  await postgres.query(`
    CREATE TABLE IF NOT EXISTS migrations (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  const rows = await postgres.query<MigrationRow>(
    'SELECT name FROM migrations ORDER BY name',
  );
  return new Set(rows.rows.map((r) => r.name));
}

async function listPending(): Promise<string[]> {
  const applied = await listApplied();
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql'));
  files.sort();
  return files.filter((f) => !applied.has(f));
}

async function runOne(file: string): Promise<void> {
  const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
  await postgres.transaction(async (client) => {
    // Run the whole script as one multi-statement — better-sqlite3 style is
    // not available here; pg executes multi-statement text inside a single
    // query call when the client is the transaction's own.
    await client.query(sql);
    await client.query('INSERT INTO migrations (name) VALUES ($1)', [file]);
  });
  log.info({ file }, 'applied migration');
}

async function main(): Promise<void> {
  const pending = await listPending();
  if (pending.length === 0) {
    log.info('no pending migrations');
    await postgres.end();
    return;
  }
  log.info({ count: pending.length }, 'applying migrations');
  for (const file of pending) {
    try {
      await runOne(file);
    } catch (err) {
      log.error({ err, file }, 'migration failed — aborting');
      await postgres.end();
      process.exitCode = 1;
      return;
    }
  }
  log.info('all migrations applied');
  await postgres.end();
}

main().catch((err) => {
  log.error({ err }, 'unhandled error in migrate');
  process.exitCode = 1;
});
