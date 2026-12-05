// Verifies the setNotFoundHandler conflict is fixed: createApp() must succeed
// (only one not-found handler per prefix), and the single handler must act as
// both SPA fallback (non-API GET -> index.html) and structured JSON 404 (API
// paths / non-GET). No PG needed — this exercises app construction only.
const env = {
  NODE_ENV: 'development',
  PG_DATABASE: 'mss', PG_USER: 'mss', PG_PASSWORD: 'mss',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  JWT_SECRET: 'dev-jwt-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'dev-refresh-secret-0123456789',
  ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'secret12345',
  SQLITE_DIR: '/tmp/mss-test-sqlite',
  BACKUP_DIR: '/tmp/mss-test-backups',
  FRONTEND_DIST_DIR: '/home/z/my-project/mss/dist/frontend',
};
Object.assign(process.env, env);

const { createApp } = await import(new URL('../dist/api/gateway/createApp.js', import.meta.url).href);

let ok = true;
let app;
try {
  app = await createApp({}); // no routePlugins -> avoids PG-dependent modules
  console.log('PASS: createApp() succeeded (single not-found handler, no conflict)');
} catch (e) {
  console.log('FAIL: createApp threw:', e.message);
  process.exit(1);
}

let r = await app.inject({ method: 'GET', url: '/api/v1/nonexistent' });
console.log(`GET  /api/v1/nonexistent -> ${r.statusCode} ${r.statusCode === 404 ? '(PASS)' : '(FAIL)'}`);
if (r.statusCode !== 404) ok = false;

r = await app.inject({ method: 'POST', url: '/api/v1/nonexistent' });
console.log(`POST /api/v1/nonexistent -> ${r.statusCode} ${r.statusCode === 404 ? '(PASS)' : '(FAIL)'}`);
if (r.statusCode !== 404) ok = false;

r = await app.inject({ method: 'GET', url: '/some-spa-page' });
const isHtml = (r.headers['content-type'] ?? '').includes('html');
console.log(`GET  /some-spa-page      -> ${r.statusCode} ${r.statusCode === 200 && isHtml ? '(PASS SPA fallback)' : '(FAIL)'}`);
if (r.statusCode !== 200 || !isHtml) ok = false;

r = await app.inject({ method: 'GET', url: '/api/v1/health' });
console.log(`GET  /api/v1/health      -> ${r.statusCode} ${r.statusCode === 200 ? '(PASS health ok)' : '(FAIL)'}`);
if (r.statusCode !== 200) ok = false;

await app.close();
process.exit(ok ? 0 : 1);
