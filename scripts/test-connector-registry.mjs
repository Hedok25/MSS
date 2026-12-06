// Smoke test for the Variant C connector registry. Imports the built
// `connectors.js` wiring module (which registers the 3 built-in adapters as a
// module side-effect) and asserts the registry is populated and each
// connector exposes the MarketplaceConnector contract. Does NOT call
// fetchAndSave (no network / no PG needed — adapters construct lazily).
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'a'.repeat(32);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'b'.repeat(32);
process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@test.local';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'password123';
process.env.PG_HOST = process.env.PG_HOST || 'localhost';
process.env.PG_PORT = process.env.PG_PORT || '5432';
process.env.PG_DATABASE = process.env.PG_DATABASE || 'mss';
process.env.PG_USER = process.env.PG_USER || 'mss';
process.env.PG_PASSWORD = process.env.PG_PASSWORD || 'x';
// Config mkdirs SQLITE_DIR/BACKUP_DIR at construction; on Amvera /data exists,
// in the sandbox it doesn't — point them at /tmp so the import succeeds.
process.env.SQLITE_DIR = process.env.SQLITE_DIR || '/tmp/mss-smoke-sqlite';
process.env.BACKUP_DIR = process.env.BACKUP_DIR || '/tmp/mss-smoke-backup';
process.env.GOOGLE_SERVICE_ACCOUNT_PATH = process.env.GOOGLE_SERVICE_ACCOUNT_PATH || '/tmp/mss-smoke-sa.json';

const { connectorRegistry } = await import('../dist/api/mp/connectors.js');

const list = connectorRegistry.list();
const ids = connectorRegistry.ids();
console.log('registered connectors:', ids.join(','));

const expect = ['wb', 'ozon', 'yandex'];
let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) {
    pass++;
    console.log('PASS', name);
  } else {
    fail++;
    console.log('FAIL', name);
  }
}

check('3 connectors registered', list.length === 3);
check('ids = wb,ozon,yandex', JSON.stringify(ids) === JSON.stringify(expect));
for (const id of expect) {
  const c = connectorRegistry.get(id);
  check(`${id}: exists`, !!c);
  check(`${id}: fetchAndSave is a function`, typeof c?.fetchAndSave === 'function');
  check(`${id}: credentialKeys non-empty`, Array.isArray(c?.credentialKeys) && c.credentialKeys.length > 0);
  check(`${id}: label is a string`, typeof c?.label === 'string' && c.label.length > 0);
}
check('get(unknown) = undefined', connectorRegistry.get('does-not-exist') === undefined);
check('has(wb) = true', connectorRegistry.has('wb') === true);
check('has(unknown) = false', connectorRegistry.has('nope') === false);

// Dispatch shape: the mp:<id>:fetch task name maps to a connector.
check('mp:wb:fetch resolves', !!connectorRegistry.get('wb'));
check('mp:ozon:fetch resolves', !!connectorRegistry.get('ozon'));
check('mp:yandex:fetch resolves', !!connectorRegistry.get('yandex'));

console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
