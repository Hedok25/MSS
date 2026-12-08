/**
 * mss — process entry point (Amvera / `npm start`).
 *
 * Two-phase bootstrap so that an INVALID ENVIRONMENT does not kill the process:
 *
 *   Phase 1 — validate env against the pure schema (src/config/schema.ts). No
 *             side effects, no import of the app. On failure, start a
 *             self-contained HTTP server (configErrorApp) that returns the
 *             config error (503) on every request. The process stays alive and
 *             reachable for diagnostics instead of crash-looping.
 *
 *   Phase 2 — env is valid: dynamically import `./index.js`, which builds
 *             `config` (directories, etc.) and runs `main()`. `main()` itself
 *             catches per-stage startup failures and enters degraded mode
 *             (see degradedApp.ts) — so runtime fatal errors (PG down, sqlite
 *             open failed, …) are also served over HTTP rather than exiting.
 *
 * The only errors that still exit(1) are ones that cannot be served over HTTP:
 * a config error that also prevents binding the port (handled by the
 * configErrorApp's own fallback port), or `app.listen` failing (EADDRINUSE,
 * handled by main()'s `.catch`).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// ESM: __dirname недоступен, вычисляем вручную
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });
import { validateEnv } from './config/schema.js';

async function bootstrap(): Promise<void> {
  const result = validateEnv(process.env);

  if (!result.success) {
    // DO NOT import index.js (or anything that imports config) here — that
    // would trigger config/index.ts build() and its process.exit(1) safety net.
    const { startConfigErrorServer } = await import('./api/gateway/configErrorApp.js');
    await startConfigErrorServer(result.issues);
    return;
  }

  // Env is valid — importing index.js builds `config` and runs main() (plus its
  // .catch for unrecoverable post-init errors such as EADDRINUSE).
  await import('./index.js');
}

bootstrap().catch((err) => {
  // Only reachable if the dynamic import itself throws (e.g. a syntax/resolve
  // error in a module). Genuine programmer error — exit loudly.
  // eslint-disable-next-line no-console
  console.error('[FATAL] bootstrap failed:', err);
  process.exit(1);
});
