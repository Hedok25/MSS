/**
 * BackupService — daily `pg_dump` to the persistent volume.
 *
 *  - Uses the `pg_dump` binary from PATH via child_process.
 *  - Output path: BACKUP_DIR/mp-YYYYMMDD-HHMMSS.dump
 *  - Old backups past BACKUP_KEEP_DAYS are pruned.
 *
 * The encrypted_secrets table is included automatically (it lives in
 * Postgres), so secrets are part of every backup.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config/index.js';
import { moduleLogger } from '../logger/index.js';

const log = moduleLogger('BackupService');

export class BackupService {
  async backup(): Promise<string> {
    const dir = config.BACKUP_DIR;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = join(dir, `mp-${stamp}.dump`);
    log.info({ file }, 'starting pg_dump');

    const args = [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--file', file,
      '--host', config.PG_HOST,
      '--port', String(config.PG_PORT),
      '--username', config.PG_USER,
      '--dbname', config.PG_DATABASE,
    ];
    // pg_dump reads PGPASSWORD from env.
    const env = { ...process.env, PGPASSWORD: config.PG_PASSWORD };

    await new Promise<void>((resolve, reject) => {
      const child = spawn('pg_dump', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const errBuf: Buffer[] = [];
      child.stderr?.on('data', (c: Buffer) => errBuf.push(c));
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`pg_dump exited ${code}: ${Buffer.concat(errBuf).toString()}`));
      });
    });

    const size = existsSync(file) ? statSync(file).size : 0;
    log.info({ file, size }, 'backup complete');
    await this.prune();
    return file;
  }

  /** Remove backups older than BACKUP_KEEP_DAYS. */
  async prune(): Promise<number> {
    const dir = config.BACKUP_DIR;
    if (!existsSync(dir)) return 0;
    const cutoff = Date.now() - config.BACKUP_KEEP_DAYS * 86400 * 1000;
    let removed = 0;
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('mp-') || !f.endsWith('.dump')) continue;
      const full = join(dir, f);
      try {
        if (statSync(full).mtimeMs < cutoff) {
          unlinkSync(full);
          removed++;
        }
      } catch (err) {
        log.warn({ err, file: full }, 'failed pruning backup');
      }
    }
    if (removed > 0) log.info({ removed }, 'pruned old backups');
    return removed;
  }

  /** List recent backups for the admin panel. */
  list(): Array<{ name: string; size: number; mtime: string }> {
    const dir = config.BACKUP_DIR;
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.startsWith('mp-') && f.endsWith('.dump'))
      .map((name) => {
        const full = join(dir, name);
        const st = statSync(full);
        return { name, size: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
  }
}

export const backupService = new BackupService();
