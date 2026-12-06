/**
 * errorPage — shared HTML "stub" page rendered when the service is in a fatal
 * state (config-error or degraded mode) and the request looks like it comes
 * from a browser.
 *
 * API clients (`/api/*`, `Accept: application/json`) keep getting the structured
 * JSON payload they expect; browsers get a human-readable, branded 503 page so
 * the user does not stare at raw JSON. Both paths return HTTP 503.
 *
 * The page is a single self-contained HTML document (inline CSS, no external
 * assets) so it renders even when the static frontend bundle / CDN is down.
 */
import type { FastifyRequest } from 'fastify';

export interface ErrorPageData {
  /** Short machine code shown as a badge, e.g. CONFIG_INVALID / DB_UNREACHABLE. */
  code: string;
  /** One-line human description of what failed. */
  message: string;
  /** Operator-facing hint: what to do to fix it. */
  hint: string;
  /** Startup stage that failed (migrations / sqlite / auth / …), if applicable. */
  stage?: string;
  /** For config errors: the list of invalid env fields. */
  issues?: { path: string; message: string }[];
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return c;
    }
  });
}

/**
 * Decide whether a request should receive the HTML stub page.
 *
 *   - `/api/*` paths always get JSON (machine contract — health probes, SDKs).
 *   - `Accept: text/html` → HTML (browsers).
 *   - `Accept: application/json` (no html) → JSON (curl --json, SDKs).
 *   - anything else (no Accept, or a wildcard Accept) → HTML for non-API paths, so a
 *     browser hitting "/" or a deep SPA link sees the stub instead of JSON.
 */
export function wantsHtmlPage(req: Pick<FastifyRequest, 'url' | 'headers'>): boolean {
  if (req.url.startsWith('/api/')) return false;
  const accept = ((req.headers.accept as string | string[] | undefined) ?? '')
    .toString()
    .toLowerCase();
  if (accept.includes('text/html')) return true;
  if (accept.includes('application/json')) return false;
  return true;
}

/** Render the self-contained fatal-error HTML page. */
export function renderFatalErrorHtml(data: ErrorPageData): string {
  const esc = escapeHtml;
  const issuesHtml =
    data.issues && data.issues.length > 0
      ? '<div class="box"><h3>Незаполненные переменные окружения</h3><ul>' +
        data.issues
          .map((i) => '<li><code>' + esc(i.path) + '</code> — ' + esc(i.message) + '</li>')
          .join('') +
        '</ul></div>'
      : '';
  const stageHtml = data.stage
    ? `<p style="margin-top:8px;color:var(--muted)">этап запуска: <code>${esc(data.stage)}</code></p>`
    : '';
  const ts = new Date().toISOString();
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="30">
<title>mss — сервис временно недоступен</title>
<style>
  :root{--bg:#0f1220;--panel:#171b2e;--accent:#5b8cff;--accent2:#8a5bff;--danger:#ff5b6e;--text:#e6e9f5;--muted:#9aa3c7;--border:#262b45}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;background:radial-gradient(1200px 600px at 50% -10%,#1b2138,var(--bg));color:var(--text);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:clamp(16px,5vw,48px)}
  .card{width:100%;max-width:620px;background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:clamp(24px,6vw,40px);box-shadow:0 20px 60px rgba(0,0,0,.45)}
  .brand{display:flex;align-items:center;gap:12px;margin-bottom:clamp(16px,4vw,22px)}
  .logo{width:38px;height:38px;border-radius:10px;background:linear-gradient(135deg,var(--accent),var(--accent2));display:flex;align-items:center;justify-content:center;font-weight:800;color:#fff;font-size:18px;flex:0 0 auto}
  .brand h1{margin:0;font-size:clamp(16px,4vw,20px);font-weight:600;letter-spacing:.5px}
  .badge{display:inline-flex;align-items:center;gap:8px;background:rgba(255,91,110,.12);color:var(--danger);border:1px solid rgba(255,91,110,.3);padding:6px 12px;border-radius:999px;font-size:13px;font-weight:600;margin-bottom:16px}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--danger)}
  h2{margin:0 0 10px;font-size:clamp(22px,6vw,30px);line-height:1.2;font-weight:700}
  .lead{margin:0 0 22px;color:var(--muted);font-size:clamp(15px,4vw,17px);line-height:1.55}
  .box{background:rgba(0,0,0,.25);border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:14px}
  .box h3{margin:0 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.8px;color:var(--muted);font-weight:600}
  .box p,.box li{margin:0;font-size:15px;line-height:1.6;color:var(--text);word-break:break-word}
  ul{margin:6px 0 0;padding-left:20px}
  li{margin-bottom:5px}
  code{background:rgba(91,140,255,.15);color:#bcd0ff;padding:1px 6px;border-radius:5px;font-size:13px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .row{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
  .btn{display:inline-flex;align-items:center;gap:8px;background:var(--accent);color:#fff;text-decoration:none;padding:11px 20px;border-radius:10px;font-weight:600;font-size:15px;border:none;cursor:pointer}
  .btn.secondary{background:transparent;border:1px solid var(--border);color:var(--muted)}
  .btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .footer{margin-top:22px;color:var(--muted);font-size:12px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
  .spin{display:inline-block;width:14px;height:14px;border:2px solid rgba(255,255,255,.3);border-top-color:#fff;border-radius:50%;animation:sp 1s linear infinite}
  @keyframes sp{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion: reduce){.spin{animation:none}.dot{animation:none}}
</style>
</head>
<body>
  <main class="card" role="alertdialog" aria-live="assertive" aria-labelledby="t">
    <div class="brand"><div class="logo">M</div><h1>mss</h1></div>
    <div class="badge"><span class="dot"></span> HTTP 503 · Сервис недоступен</div>
    <h2 id="t">Сервис временно не работает</h2>
    <p class="lead">Приложение запустилось, но не смогло полностью инициализироваться. Страница обновится автоматически — или нажмите «Обновить».</p>
    <div class="box">
      <h3>Причина</h3>
      <p><strong>${esc(data.code)}</strong> · ${esc(data.message)}</p>
      ${stageHtml}
    </div>
    ${issuesHtml}
    <div class="box">
      <h3>Что делать</h3>
      <p>${esc(data.hint)}</p>
    </div>
    <div class="row">
      <button class="btn" type="button" onclick="location.reload()"><span class="spin"></span> Обновить</button>
      <a class="btn secondary" href="/api/v1/health/ready">Детали (JSON)</a>
    </div>
    <div class="footer">
      <span>mss · режим ограниченной работы</span>
      <span>${esc(ts)}</span>
    </div>
  </main>
</body>
</html>`;
}
