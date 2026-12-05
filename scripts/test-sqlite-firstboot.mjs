// Verifies the first-boot SQLITE_CANTOPEN fix: openAll() on a dir with no
// replica files must NOT throw (files are created later by replication), and
// get() on a still-missing file must throw a clear, actionable error.
const env = {
  NODE_ENV: 'development',
  PG_DATABASE: 'mss', PG_USER: 'mss', PG_PASSWORD: 'mss',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  JWT_SECRET: 'dev-jwt-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'dev-refresh-secret-0123456789',
  ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'secret12345',
  SQLITE_DIR: '/tmp/mss-sqlite-test-empty',
  BACKUP_DIR: '/tmp/mss-sqlite-test-backups',
};
Object.assign(process.env, env);

const fs = await import('node:fs');
fs.rmSync(env.SQLITE_DIR, { recursive: true, force: true });
fs.rmSync(env.BACKUP_DIR, { recursive: true, force: true });

const { sqliteReplicas } = await import(new URL('../dist/database/SqliteReplicaManager.js', import.meta.url).href);

let ok = true;
try {
  sqliteReplicas.openAll();
  console.log('PASS: openAll() on empty dir did not throw (first-boot SQLITE_CANTOPEN fixed)');
} catch (e) {
  console.log('FAIL: openAll threw:', e.message); ok = false;
}

try {
  sqliteReplicas.get('seller');
  console.log('FAIL: get(seller) did not throw on missing file'); ok = false;
} catch (e) {
  console.log('PASS: get(seller) threw a clear error:', e.message);
}

await sqliteReplicas.closeAll();
process.exit(ok ? 0 : 1);
