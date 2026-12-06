// Generates a preview of the fatal-error HTML stub page so it can be opened in
// a browser without deploying. Uses the same renderFatalErrorHtml() the
// config-error / degraded servers serve at runtime.
import { writeFileSync } from 'node:fs';
import { renderFatalErrorHtml } from '../dist/api/gateway/errorPage.js';

const out = '/home/z/my-project/download/mss-error-stub.html';

// Representative sample: a degraded-mode startup failure (PG unreachable).
const html = renderFatalErrorHtml({
  code: 'DB_UNREACHABLE',
  message: 'connect ECONNREFUSED 127.0.0.1:5432',
  hint:
    'PostgreSQL недоступен. Проверьте переменные PG_HOST / PG_PORT и сетевую ' +
    'доступность кластера, затем перезапустите контейнер.',
  stage: 'migrations',
});

writeFileSync(out, html);
console.log(`wrote ${out} (${html.length} bytes)`);

// And a config-error variant (lists missing env fields).
const html2 = renderFatalErrorHtml({
  code: 'CONFIG_INVALID',
  message: 'Неверная конфигурация окружения — обязательные переменные не заданы или некорректны.',
  hint:
    'Задайте обязательные переменные окружения и перезапустите контейнер ' +
    '(PG_USER, PG_PASSWORD, PG_DATABASE, ENCRYPTION_KEY, JWT_SECRET, JWT_REFRESH_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD).',
  issues: [
    { path: 'PG_USER', message: 'Required' },
    { path: 'PG_PASSWORD', message: 'Required' },
    { path: 'ENCRYPTION_KEY', message: 'Required' },
    { path: 'JWT_SECRET', message: 'Required' },
    { path: 'ADMIN_PASSWORD', message: 'Required' },
  ],
});
writeFileSync('/home/z/my-project/download/mss-error-stub-config.html', html2);
console.log(`wrote /home/z/my-project/download/mss-error-stub-config.html (${html2.length} bytes)`);
