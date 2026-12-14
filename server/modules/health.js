// WP-01B: public health endpoint.
//
// GET /healthz verifies the app process is serving and PostgreSQL
// answers a lightweight bounded query. It is mounted before session
// and passport middleware, so it requires no authentication, creates
// no session, and mutates no data.
//
// Responses deliberately contain only a status word. Database
// details, credentials, stack traces, and internal configuration
// are never exposed, including on failure.
//
// Bounded outstanding work and retention: at most one database
// operation is ever outstanding, and each operation creates exactly
// one shared bounded response promise. The response deadline bounds
// HTTP response time; the single-flight gate is released only when
// the underlying pool.query actually settles, whether it stalls
// acquiring a client or executing. Once an operation exceeds its
// deadline, subsequent checks return 503 immediately without
// attaching new reactions or timers to the unresolved operation,
// so neither database work nor promise reactions accumulate during
// a prolonged stall. When the stalled operation settles, its
// result is cached and the next check after the cache interval
// retries, so recovery is automatic. The pg query_timeout
// additionally makes the driver settle a stalled execution and
// recycle or destroy the client.

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_CACHE_MS = 5000;

function createHealthHandler({ pool, timeoutMs = DEFAULT_TIMEOUT_MS, cacheMs = DEFAULT_CACHE_MS }) {
  let cached = null; // { healthy: boolean, at: number }
  let operation = null; // { deadlineExceeded, response }

  function startOperation() {
    const op = { deadlineExceeded: false, response: null };
    const check = Promise.resolve()
      .then(() => pool.query({ text: 'SELECT 1', query_timeout: timeoutMs }))
      .then(
        () => true,
        () => {
          // Generic log line only; the error object may contain
          // connection details and must not reach logs or response.
          console.error('Health check failed');
          return false;
        }
      )
      .then((healthy) => {
        cached = { healthy, at: Date.now() };
        if (operation === op) {
          operation = null;
        }
        return healthy;
      });

    // One shared bounded response promise per operation. Every
    // concurrent waiter awaits this same promise, which settles at
    // the deadline at the latest, releasing all reactions then.
    let timer;
    op.response = Promise.race([
      check,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          op.deadlineExceeded = true;
          resolve(false);
        }, timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));

    operation = op;
    return op;
  }

  return async function healthHandler(req, res) {
    res.set('Cache-Control', 'no-store');

    if (cached && Date.now() - cached.at < cacheMs) {
      return cached.healthy
        ? res.status(200).json({ status: 'ok' })
        : res.status(503).json({ status: 'unavailable' });
    }

    const op = operation || startOperation();
    if (op.deadlineExceeded) {
      // Immediate generic 503: no new race, timer, or reaction is
      // attached to the unresolved operation.
      return res.status(503).json({ status: 'unavailable' });
    }

    const healthy = await op.response;
    return healthy
      ? res.status(200).json({ status: 'ok' })
      : res.status(503).json({ status: 'unavailable' });
  };
}

// Single mount point so the WW-02B.2 server/app.js extraction only
// has to move one call. Wherever it lands, it must stay before
// session and passport middleware.
function mountHealthRoute(app, options) {
  app.get('/healthz', createHealthHandler(options));
}

module.exports = {
  createHealthHandler,
  mountHealthRoute,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_CACHE_MS,
};
