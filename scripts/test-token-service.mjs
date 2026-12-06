// Smoke test for the token system wiring (no live PG in the sandbox — the SQL
// execution against mp_tokens is pattern-matched to CryptoService and verified
// by typecheck/build; this test covers everything reachable without PG):
//  - TokenService surface (all methods present)
//  - config: PROJECT_NAME / PROJECT_ID / PROXY_API_BASE_URL read from env
//  - cryptoService encrypt→decrypt round-trip (the payload encryption TokenService
//    relies on) preserves the credential payload
//  - metaRoutes + tokenRoutes modules load (route registration is sound)
process.env.NODE_ENV = 'test';
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.JWT_SECRET = 'dev-jwt-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'dev-refresh-secret-0123456789';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.ADMIN_PASSWORD = 'secret12345';
process.env.PG_DATABASE = 'mss';
process.env.PG_USER = 'mss';
process.env.PG_PASSWORD = 'x';
process.env.SQLITE_DIR = '/tmp/mss-token-smoke-sqlite';
process.env.BACKUP_DIR = '/tmp/mss-token-smoke-backup';
process.env.GOOGLE_SERVICE_ACCOUNT_PATH = '/tmp/mss-token-smoke-sa.json';
process.env.PROJECT_NAME = 'Test Project';
process.env.PROJECT_ID = 'test-proj-1';
process.env.PROXY_API_BASE_URL = 'https://proxy.example.com';

const { tokenService } = await import('../dist/security/TokenService.js');
const { cryptoService } = await import('../dist/security/CryptoService.js');
const { config } = await import('../dist/config/index.js');
const { metaRoutes } = await import('../dist/api/meta.js');
const { tokenRoutes } = await import('../dist/api/admin/tokenRoutes.js');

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

// 1. TokenService surface
check('tokenService.list is function', typeof tokenService.list === 'function');
check('tokenService.create is function', typeof tokenService.create === 'function');
check('tokenService.update is function', typeof tokenService.update === 'function');
check('tokenService.delete is function', typeof tokenService.delete === 'function');
check('tokenService.getActiveCreds is function', typeof tokenService.getActiveCreds === 'function');
check('tokenService.ensureProxyApiToken is function', typeof tokenService.ensureProxyApiToken === 'function');
check('tokenService.checkAllValidity is function', typeof tokenService.checkAllValidity === 'function');

// 2. config: project identity + proxyAPI base URL
check('PROJECT_NAME from env', config.PROJECT_NAME === 'Test Project');
check('PROJECT_ID from env', config.PROJECT_ID === 'test-proj-1');
check('PROXY_API_BASE_URL from env', config.PROXY_API_BASE_URL === 'https://proxy.example.com');

// 3. crypto round-trip (TokenService encrypts JSON credential payloads with this)
const payload = { token: 'wb-secret-abc-123', email: 'user@example.com', password: 'p@ss' };
const blob = cryptoService.encrypt(JSON.stringify(payload));
const back = JSON.parse(cryptoService.decrypt(blob));
check('crypto round-trip preserves payload', back.token === payload.token && back.email === payload.email && back.password === payload.password);
check('ciphertext is not plaintext', !blob.encrypted_value.includes('wb-secret-abc-123'));
check('crypto iv + auth_tag present', !!blob.iv && !!blob.auth_tag);

// 4. route plugins loaded (functions)
check('metaRoutes is a function', typeof metaRoutes === 'function');
check('tokenRoutes is a function', typeof tokenRoutes === 'function');

console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
