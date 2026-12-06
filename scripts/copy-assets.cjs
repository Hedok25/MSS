// copy-assets.cjs — copies non-TS files that tsc leaves behind into dist/.
//
//   - src/database/migrations/*.sql → dist/database/migrations/   (applied at boot)
//   - src/core/queue/worker.cjs     → dist/core/queue/worker.cjs
//
// Run automatically as part of `npm run build`.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

// Single-file assets.
const assets = [
  ['src/core/queue/worker.cjs', 'dist/core/queue/worker.cjs'],
];

for (const [from, to] of assets) {
  const src = path.join(root, from);
  const dst = path.join(root, to);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  console.log(`[copy-assets] ${from} → ${to}`);
}

// Whole-directory assets (recursive; only .sql so stray files don't leak).
const dirs = [
  ['src/database/migrations', 'dist/database/migrations'],
];

for (const [from, to] of dirs) {
  const src = path.join(root, from);
  const dst = path.join(root, to);
  if (!fs.existsSync(src)) continue;
  fs.mkdirSync(dst, { recursive: true });
  let count = 0;
  for (const name of fs.readdirSync(src)) {
    if (!name.endsWith('.sql')) continue;
    fs.copyFileSync(path.join(src, name), path.join(dst, name));
    count++;
  }
  console.log(`[copy-assets] ${from}/*.sql → ${to}/ (${count} files)`);
}
