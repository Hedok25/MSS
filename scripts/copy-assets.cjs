// copy-assets.cjs — copies non-TS files that tsc leaves behind into dist/.
//
//  - src/core/queue/worker.cjs → dist/core/queue/worker.cjs
//
// Run automatically as part of `npm run build`.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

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
