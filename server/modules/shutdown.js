// WP-01C: process lifecycle, kept separate from application
// construction so the WW-02B.2 server/app.js extraction only moves
// app building; this module stays with the process entry point.
//
// On SIGTERM/SIGINT: stop health v2 startup verification retries
// (stopHealthChecks, when given), stop accepting new requests, reject requests
// arriving on existing keep-alive connections, let in-flight
// requests drain within a bounded deadline, force-close whatever
// remains, close the PostgreSQL pool within its own deadline, then
// exit. Overall budget: 10s drain + 2s server-close + 3s pool = 15s worst
// case, inside Fly's 20s kill timeout. Neither the server-close
// callback nor pool.end() can prevent eventual exit. Repeated
// signals during any phase are ignored safely.
//
// Exit-code policy: 0 when shutdown completes gracefully (clean
// drain and pool close, or pool close failure already logged);
// 1 when a deadline forced completion (drain or pool-close
// timeout), so forced termination is visible in process history.
//
// WW-02B.2 integration: mount shutdownGate as the first middleware
// in app.js (before health, session, and routes) and keep
// registerShutdownHandlers in the entry point. Both share the
// module-level shutdownState.

const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
const DEFAULT_POOL_CLOSE_TIMEOUT_MS = 3000;
const DEFAULT_SERVER_CLOSE_TIMEOUT_MS = 2000;

const shutdownState = { shuttingDown: false };

// Rejects requests that arrive after shutdown begins, including
// pipelined or subsequent requests on existing keep-alive
// connections, before any session, auth, or database work.
function createShutdownGate(state = shutdownState) {
  return function shutdownGate(req, res, next) {
    if (!state.shuttingDown) {
      return next();
    }
    res.set('Connection', 'close');
    return res.status(503).json({ status: 'unavailable' });
  };
}

const shutdownGate = createShutdownGate();

function withDeadline(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise.then(
      () => ({ settled: true, ok: true }),
      () => ({ settled: true, ok: false })
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ settled: false, ok: false }), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function createShutdown({
  server,
  pool,
  stopHealthChecks,
  state = shutdownState,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  poolCloseTimeoutMs = DEFAULT_POOL_CLOSE_TIMEOUT_MS,
  serverCloseTimeoutMs = DEFAULT_SERVER_CLOSE_TIMEOUT_MS,
  exit = (code) => process.exit(code),
  log = console.log,
}) {
  return async function shutdown(signal) {
    if (state.shuttingDown) {
      log(`Shutdown already in progress; ignoring ${signal}`);
      return;
    }
    state.shuttingDown = true;
    log(`Received ${signal}; draining requests`);
    let forced = false;

    // Health v2 startup verification: no retry may start once shutdown
    // begins, and certainly none after pool.end(). Synchronous and called
    // once (the guard above ignores repeated signals); a failure is
    // logged generically and never delays or blocks the shutdown.
    if (typeof stopHealthChecks === 'function') {
      try {
        stopHealthChecks();
      } catch {
        log('Health check stop failed');
      }
    }

    // Stop accepting new connections; the gate rejects new
    // requests on existing connections; in-flight requests drain.
    const drained = new Promise((resolve) => {
      server.close(() => resolve());
    });
    // Close idle keep-alive sockets now and as in-flight requests
    // finish, so completed connections cannot block the drain.
    let idleTimer = null;
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
      idleTimer = setInterval(() => server.closeIdleConnections(), 100);
      if (idleTimer.unref) idleTimer.unref();
    }

    const drainResult = await withDeadline(drained, drainTimeoutMs);
    if (idleTimer) clearInterval(idleTimer);
    if (!drainResult.settled) {
      forced = true;
      log('Drain deadline exceeded; force-closing connections');
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      // Even a server-close callback that never fires cannot
      // block exit: bound this wait too.
      await withDeadline(drained, serverCloseTimeoutMs);
    }

    const poolResult = await withDeadline(
      Promise.resolve().then(() => pool.end()),
      poolCloseTimeoutMs
    );
    if (!poolResult.settled) {
      forced = true;
      log('Database pool close deadline exceeded; exiting anyway');
    } else if (!poolResult.ok) {
      // Generic line only; pool errors can carry connection details.
      log('Database pool close failed');
    } else {
      log('Database pool closed');
    }

    log(forced ? 'Shutdown forced by deadline' : 'Shutdown complete');
    exit(forced ? 1 : 0);
  };
}

function registerShutdownHandlers(options, target = process) {
  const shutdown = createShutdown(options);
  target.on('SIGTERM', () => shutdown('SIGTERM'));
  target.on('SIGINT', () => shutdown('SIGINT'));
  return shutdown;
}

module.exports = {
  createShutdown,
  createShutdownGate,
  registerShutdownHandlers,
  shutdownGate,
  shutdownState,
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_POOL_CLOSE_TIMEOUT_MS,
  DEFAULT_SERVER_CLOSE_TIMEOUT_MS,
};
