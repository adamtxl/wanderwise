// WP-01B + WP-02H.3B health architecture.
//
// GET /healthz (permanent Fly proxy target) and GET /livez:
// startup readiness latch, then process liveness. Until the
// startup database verification succeeds they return 503; after
// it latches they return 200 with zero database queries, so Fly
// proxy polls can never keep Neon awake.
// GET /readyz: authenticated database readiness. Ordinary checks
// keep WP-01B bounded single-flight behavior and 5s cache. A
// request carrying X-Readiness-Nonce performs a fresh bounded
// check bypassing the cache and echoes the nonce, for deployment
// and rollback verification. Invalid credentials cause zero
// database operations. All responses carry X-Health-Contract: 2.
//
// Bounded outstanding work: at most one database operation is
// outstanding; each operation has one shared bounded response
// promise; post-deadline checks return 503 immediately without
// attaching reactions or timers to a stalled operation.

const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_CACHE_MS = 5000;
const FRESH_MIN_INTERVAL_MS = 1000;
const NONCE_TTL_MS = 10 * 60 * 1000;
const MAX_NONCES = 1000;
const CONTRACT = '2';

function createDbChecker({ pool, timeoutMs = DEFAULT_TIMEOUT_MS, cacheMs = DEFAULT_CACHE_MS }) {
  let cached = null;
  let operation = null;
  let lastFreshAt = 0;

  function startOperation() {
    const op = { deadlineExceeded: false, response: null, startedAt: Date.now() };
    const check = Promise.resolve()
      .then(() => pool.query({ text: 'SELECT 1', query_timeout: timeoutMs }))
      .then(
        () => true,
        () => {
          console.error('Health check failed');
          return false;
        }
      )
      .then((healthy) => {
        cached = { healthy, at: Date.now() };
        if (operation === op) operation = null;
        return healthy;
      });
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

  // Returns { healthy, checkedAt, rateLimited }
  async function check({ fresh = false, exemptRateLimit = false } = {}) {
    const now = Date.now();
    if (!fresh && cached && now - cached.at < cacheMs) {
      return { healthy: cached.healthy, checkedAt: cached.at };
    }
    if (fresh && !exemptRateLimit && !operation && now - lastFreshAt < FRESH_MIN_INTERVAL_MS && lastFreshAt !== 0) {
      return { healthy: false, checkedAt: now, rateLimited: true };
    }
    if (fresh && operation) {
      // F3: never accept evidence from an operation that began
      // before this fresh request arrived. Wait (bounded by the
      // existing operation deadline) for it to settle, then run a
      // genuinely new operation. If it is stalled past deadline,
      // fail safely for retry without attaching to it further.
      const existing = operation;
      await existing.response;
      if (operation === existing) {
        return { healthy: false, checkedAt: Date.now() };
      }
    }
    if (fresh) lastFreshAt = Date.now();
    const op = operation || startOperation();
    if (op.deadlineExceeded) {
      return { healthy: false, checkedAt: Date.now() };
    }
    const healthy = await op.response;
    return { healthy, checkedAt: cached ? cached.at : Date.now() };
  }

  return { check };
}

function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function createHealthHandlers(options = {}) {
  const checker = options.checker || createDbChecker(options);
  const getToken = options.getToken || (() => process.env.READINESS_TOKEN);
  const getPreviousToken =
    options.getPreviousToken || (() => process.env.READINESS_TOKEN_PREVIOUS);
  const backoff = options.startupBackoffMs || [0, 1000, 2000, 4000, 8000, 15000];
  let latched = Boolean(options.startLatched);
  let stopped = false;
  let startupTimer = null;
  const nonces = new Map(); // hash -> expiry

  function pruneNonces(now) {
    for (const [k, exp] of nonces) if (exp <= now) nonces.delete(k);
    while (nonces.size >= MAX_NONCES) nonces.delete(nonces.keys().next().value);
  }

  async function startupLoop(attempt = 0) {
    if (stopped || latched) return;
    const { healthy } = await checker.check();
    if (stopped) return;
    if (healthy) {
      latched = true;
      console.log('Startup database verification succeeded');
      return;
    }
    const delay = backoff[Math.min(attempt + 1, backoff.length - 1)];
    startupTimer = setTimeout(() => startupLoop(attempt + 1), delay);
    if (startupTimer.unref) startupTimer.unref();
  }

  function mark(res) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Health-Contract', CONTRACT);
  }

  function liveness(req, res) {
    mark(res);
    return latched
      ? res.status(200).json({ status: 'ok' })
      : res.status(503).json({ status: 'unavailable' });
  }

  async function readiness(req, res) {
    mark(res);
    const expected = getToken();
    if (!expected) {
      // Missing server secret fails closed, visibly distinct in logs.
      console.error('Readiness token not configured');
      return res.status(503).json({ status: 'unavailable' });
    }
    const provided = req.get ? req.get('x-readiness-token') : req.headers['x-readiness-token'];
    if (!tokenMatches(provided, expected) && !tokenMatches(provided, getPreviousToken())) {
      return res.status(404).json({ status: 'not_found' });
    }
    const nonce = req.get ? req.get('x-readiness-nonce') : req.headers['x-readiness-nonce'];
    if (nonce !== undefined) {
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(String(nonce))) {
        return res.status(400).json({ status: 'invalid_nonce' });
      }
      const now = Date.now();
      pruneNonces(now);
      const hash = crypto.createHash('sha256').update(String(nonce)).digest('hex');
      if (nonces.has(hash)) {
        return res.status(409).json({ status: 'nonce_replayed' });
      }
      nonces.set(hash, now + NONCE_TTL_MS);
      const result = await checker.check({ fresh: true });
      if (result.rateLimited) {
        return res.status(429).json({ status: 'rate_limited' });
      }
      return result.healthy
        ? res.status(200).json({
            status: 'ok',
            contract: 2,
            nonce: String(nonce),
            checked_at: new Date(result.checkedAt).toISOString(),
          })
        : res.status(503).json({ status: 'unavailable' });
    }
    const result = await checker.check();
    return result.healthy
      ? res.status(200).json({ status: 'ok', contract: 2 })
      : res.status(503).json({ status: 'unavailable' });
  }

  return {
    healthz: liveness,
    livez: liveness,
    readyz: readiness,
    startStartupVerification() {
      if (!latched) startupLoop(0);
    },
    stop() {
      stopped = true;
      if (startupTimer) clearTimeout(startupTimer);
    },
    isLatched: () => latched,
    _setLatched(v) {
      latched = v;
    },
  };
}

// Back-compat: old createHealthHandler was DB-checking /healthz.
// It now returns the latch/liveness handler; tests updated.
function createHealthHandler(options) {
  const handlers = createHealthHandlers(options);
  handlers.startStartupVerification();
  return handlers.healthz;
}

function mountHealthRoute(app, options) {
  const handlers = createHealthHandlers(options);
  app.get('/healthz', handlers.healthz);
  app.get('/livez', handlers.livez);
  app.get('/readyz', handlers.readyz);
  handlers.startStartupVerification();
  return handlers;
}

module.exports = {
  createHealthHandler,
  createHealthHandlers,
  createDbChecker,
  mountHealthRoute,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_CACHE_MS,
  CONTRACT,
};
