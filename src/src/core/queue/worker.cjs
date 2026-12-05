// worker.cjs — worker thread entry for workerpool.
//
// workerpool loads this file in each worker thread and exposes its exports.
// We only need `workerpool.worker()` so the main process can `pool.exec(fn)`
// arbitrary pure functions inside the thread. No DB, no FS — pure CPU only.

const workerpool = require('workerpool');

workerpool.worker({
  // No named handlers: pool.exec(fn, []) sends the function source over.
  // workerpool serialises the function via its `methods` mechanism; exposing
  // a single passthrough is enough because callers always pass their own fn.
});

// The pool calls `eval`-style exec for anonymous functions; the empty worker
// object above is enough to keep the thread alive and ready.
