// Verifies the Variant 2 structure-aware SQLite replica factory WITHOUT a
// Postgres connection: each structure gets an isolated SqliteReplicaManager
// rooted at <SQLITE_DIR>/<id>/, the default singleton stays at SQLITE_DIR root
// (backward compatible), managers are cached, bad ids are rejected, and
// openAll() on an empty structure dir does not throw (files created lazily).
const SQLITE_DIR = '/tmp/mss-struct-test';
const env = {
  NODE_ENV: 'development',
  PG_DATABASE: 'mss', PG_USER: 'mss', PG_PASSWORD: 'mss',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  JWT_SECRET: 'dev-jwt-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'dev-refresh-secret-0123456789',
  ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'secret12345',
  SQLITE_DIR,
  BACKUP_DIR: '/tmp/mss-struct-test-backups',
};
Object.assign(process.env, env);

const fs = await import('node:fs');
fs.rmSync(SQLITE_DIR, { recursive: true, force: true });

const { sqliteReplicas, sqliteReplicaRegistry } = await import(
  new URL('../dist/database/SqliteReplicaManager.js', import.meta.url).href
);

let ok = true;
const check = (cond, msg) => { if (cond) console.log('PASS:', msg); else { console.log('FAIL:', msg); ok = false; } };

// 1. default singleton rooted at SQLITE_DIR (backward compat — single structure)
check(sqliteReplicas.dir === SQLITE_DIR, `default singleton dir = ${SQLITE_DIR} (got ${sqliteReplicas.dir})`);

// 2. per-structure isolation
const s1 = sqliteReplicaRegistry.forStructure('s1');
const s2 = sqliteReplicaRegistry.forStructure('s2');
check(s1.dir === `${SQLITE_DIR}/s1`, `s1 dir = ${SQLITE_DIR}/s1 (got ${s1.dir})`);
check(s2.dir === `${SQLITE_DIR}/s2`, `s2 dir = ${SQLITE_DIR}/s2 (got ${s2.dir})`);
check(s1.filePath('seller') === `${SQLITE_DIR}/s1/seller.sqlite`, `s1 seller path isolated`);
check(s1.filePath('seller') !== s2.filePath('seller'), 's1/s2 seller paths do not collide');
check(s1.filePath('wb') === `${SQLITE_DIR}/s1/mp_wb.sqlite`, 's1 wb path isolated');

// 3. caching — same id returns the same instance
check(sqliteReplicaRegistry.forStructure('s1') === s1, 'manager cached per structure id');
check(sqliteReplicaRegistry.has('s2'), 'registry tracks created structures');
check(!sqliteReplicaRegistry.has('never'), 'registry reports unknown structures');

// 4. bad ids rejected (path-traversal / unsafe chars)
for (const bad of ['../evil', '', 'a b', 'a/b']) {
  try { sqliteReplicaRegistry.forStructure(bad); check(false, `bad id "${bad}" rejected`); }
  catch { check(true, `bad id "${bad}" rejected`); }
}

// 5. openAll on an empty structure dir does NOT throw (first-boot: no files yet)
try { s1.openAll(); check(true, 's1 openAll() on empty dir did not throw'); }
catch (e) { check(false, `s1 openAll threw: ${e.message}`); }
check(fs.existsSync(`${SQLITE_DIR}/s1`), 's1 dir created by openAll');

// 6. get() on a still-missing file throws a clear, actionable error
try { s1.get('seller'); check(false, 'get(seller) on missing file did not throw'); }
catch (e) { check(/not available/.test(e.message), `get(seller) threw clearly: ${e.message}`); }

await sqliteReplicaRegistry.closeAll();
check(!fs.existsSync(`${SQLITE_DIR}/s1/seller.sqlite`), 'no replica files leaked before replication');

console.log(ok ? '\nALL PASS' : '\nSOME FAIL');
process.exit(ok ? 0 : 1);
