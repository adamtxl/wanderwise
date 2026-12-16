/*
  WP-01C graceful shutdown tests. Real HTTP servers on ephemeral
  127.0.0.1 ports; pool and exit are fakes. No database connection
  is opened.
*/
// Vitest 1's bare require entry throws. Node 22.12+ can require its ESM entry.
const { beforeEach, describe, expect, it, vi } = require('vitest/dist/index.js');
const http = require('http');

const { createShutdown, createShutdownGate, shutdownState } = require('./shutdown');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/` });
    });
  });
}

function fakePool(overrides = {}) {
  return { end: vi.fn(async () => {}), ...overrides };
}

describe('graceful shutdown', () => {
  beforeEach(() => {
    shutdownState.shuttingDown = false;
  });
  it('drains an in-flight request, closes pool, exits 0', async () => {
    let finishRequest;
    const { server, url } = await startServer((req, res) => {
      finishRequest = () => {
        res.writeHead(200);
        res.end('done');
      };
    });
    const pool = fakePool();
    const exit = vi.fn();
    const shutdown = createShutdown({
      server,
      pool,
      drainTimeoutMs: 2000,
      exit,
      log: () => {},
    });

    const responsePromise = fetch(url);
    await vi.waitFor(() => expect(finishRequest).toBeDefined());
    const shutdownPromise = shutdown('SIGTERM');
    finishRequest();

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('done');
    await shutdownPromise;
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('stops accepting new requests during shutdown', async () => {
    let finishRequest;
    const { server, url } = await startServer((req, res) => {
      finishRequest = () => res.end('done');
    });
    const shutdown = createShutdown({
      server,
      pool: fakePool(),
      drainTimeoutMs: 2000,
      exit: vi.fn(),
      log: () => {},
    });

    const first = fetch(url);
    await vi.waitFor(() => expect(finishRequest).toBeDefined());
    const shutdownPromise = shutdown('SIGINT');

    await expect(fetch(url)).rejects.toThrow();
    finishRequest();
    await first;
    await shutdownPromise;
  });

  it('force-closes stalled requests at the drain deadline', async () => {
    let entered = false;
    const { server, url } = await startServer(() => {
      entered = true; // Never responds.
    });
    const pool = fakePool();
    const exit = vi.fn();
    const shutdown = createShutdown({
      server,
      pool,
      drainTimeoutMs: 100,
      exit,
      log: () => {},
    });

    const stalled = fetch(url).catch((err) => err);
    await vi.waitFor(() => expect(entered).toBe(true));
    const started = Date.now();
    await shutdown('SIGTERM');

    expect(Date.now() - started).toBeLessThan(2000);
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(await stalled).toBeInstanceOf(Error);
  });

  it('handles repeated signals safely, running the sequence once', async () => {
    const { server } = await startServer((req, res) => res.end('ok'));
    const pool = fakePool();
    const exit = vi.fn();
    const shutdown = createShutdown({
      server,
      pool,
      drainTimeoutMs: 2000,
      exit,
      log: () => {},
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGTERM'), shutdown('SIGINT')]);
    await shutdown('SIGTERM');

    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('still exits when pool close fails, without leaking details', async () => {
    const { server } = await startServer((req, res) => res.end('ok'));
    const pool = fakePool({
      end: vi.fn(async () => {
        throw new Error('postgres://user:password@db.internal/prod');
      }),
    });
    const exit = vi.fn();
    const logs = [];
    const shutdown = createShutdown({
      server,
      pool,
      drainTimeoutMs: 2000,
      exit,
      log: (line) => logs.push(line),
    });

    await shutdown('SIGTERM');

    expect(exit).toHaveBeenCalledWith(0);
    expect(logs.join('\n')).not.toContain('password');
    expect(logs.join('\n')).toContain('Database pool close failed');
  });

  it('exits within budget when pool.end never settles', async () => {
    const { server } = await startServer((req, res) => res.end('ok'));
    const pool = fakePool({ end: vi.fn(() => new Promise(() => {})) });
    const exit = vi.fn();
    const logs = [];
    const shutdown = createShutdown({
      server,
      pool,
      state: { shuttingDown: false },
      drainTimeoutMs: 2000,
      poolCloseTimeoutMs: 100,
      exit,
      log: (line) => logs.push(line),
    });
    const started = Date.now();
    const first = shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 50));
    await shutdown('SIGTERM'); // repeated during pool-close phase
    await first;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.join('\n')).toContain('pool close deadline exceeded');
  });

  it('exits when the server-close callback never fires', async () => {
    const server = {
      close: vi.fn(() => {}), // callback never invoked
      closeIdleConnections: vi.fn(),
      closeAllConnections: vi.fn(),
    };
    const pool = fakePool();
    const exit = vi.fn();
    const shutdown = createShutdown({
      server,
      pool,
      state: { shuttingDown: false },
      drainTimeoutMs: 50,
      serverCloseTimeoutMs: 50,
      poolCloseTimeoutMs: 100,
      exit,
      log: () => {},
    });
    const started = Date.now();
    const first = shutdown('SIGINT');
    await shutdown('SIGTERM'); // repeated during drain phase
    await first;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(server.closeAllConnections).toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('rejects new requests on an existing keep-alive connection', async () => {
    const state = { shuttingDown: false };
    const gate = createShutdownGate(state);
    const handled = [];
    let finishFirst;
    const { server, url } = await startServer((req, res) => {
      // Minimal express-style adapter for the gate middleware.
      res.set = (k, v) => res.setHeader(k, v);
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (body) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
        return res;
      };
      gate(req, res, () => {
        handled.push(req.url);
        if (req.url === '/first') {
          finishFirst = () => {
            res.writeHead(200);
            res.end('first done');
          };
        } else {
          res.writeHead(200);
          res.end('second done');
        }
      });
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = (path) =>
      new Promise((resolve, reject) => {
        http
          .get(url.replace(/\/$/, '') + path, { agent }, (res) => {
            let body = '';
            res.on('data', (c) => {
              body += c;
            });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
          })
          .on('error', reject);
      });

    const firstPromise = get('/first');
    await vi.waitFor(() => expect(finishFirst).toBeDefined());
    const shutdown = createShutdown({
      server,
      pool: fakePool(),
      state,
      drainTimeoutMs: 2000,
      exit: vi.fn(),
      log: () => {},
    });
    const shutdownPromise = shutdown('SIGTERM');
    const secondPromise = get('/second'); // same persistent connection
    finishFirst();

    const first = await firstPromise;
    expect(first.status).toBe(200);
    expect(first.body).toBe('first done');
    const second = await secondPromise;
    expect(second.status).toBe(503);
    expect(second.headers.connection).toBe('close');
    expect(handled).toEqual(['/first']); // second handler never ran
    await shutdownPromise;
    agent.destroy();
  });
});

// WW-02B.2 integration of health v2 (WP-02H.3B): server.js passes the
// startup verification's stop() to graceful shutdown as stopHealthChecks.
describe('graceful shutdown stops health v2 startup verification', () => {
  const { createHealthHandlers } = require('./health');

  // A server whose close callback fires at once, recording the order.
  function orderedServer(order) {
    return {
      close: vi.fn((cb) => {
        order.push('server.close');
        cb();
      }),
      closeIdleConnections: vi.fn(),
      closeAllConnections: vi.fn(),
    };
  }

  // Real health v2 handlers with a synthetic checker; never a database.
  function startupHandlers(check) {
    const checker = { check: vi.fn(check) };
    const handlers = createHealthHandlers({ checker, startupBackoffMs: [0, 20, 20] });
    return { checker, handlers };
  }

  it('stops health checks first, before the drain and pool close, once across repeated signals', async () => {
    const order = [];
    const pool = fakePool({ end: vi.fn(async () => order.push('pool.end')) });
    const stopHealthChecks = vi.fn(() => order.push('stopHealthChecks'));
    const exit = vi.fn();
    const shutdown = createShutdown({
      server: orderedServer(order),
      pool,
      stopHealthChecks,
      state: { shuttingDown: false },
      exit,
      log: () => {},
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGTERM'), shutdown('SIGINT')]);
    await shutdown('SIGTERM');

    expect(order).toEqual(['stopHealthChecks', 'server.close', 'pool.end']);
    expect(stopHealthChecks).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a failing stop is logged generically and never blocks, delays or fails shutdown', async () => {
    const order = [];
    const pool = fakePool({ end: vi.fn(async () => order.push('pool.end')) });
    const exit = vi.fn();
    const logs = [];
    const shutdown = createShutdown({
      server: orderedServer(order),
      pool,
      stopHealthChecks: () => {
        throw new Error('postgres://user:password@db.internal/prod');
      },
      state: { shuttingDown: false },
      exit,
      log: (line) => logs.push(line),
    });
    const started = Date.now();
    await shutdown('SIGTERM');

    expect(Date.now() - started).toBeLessThan(1000);
    expect(order).toEqual(['server.close', 'pool.end']);
    expect(exit).toHaveBeenCalledWith(0);
    expect(logs).toContain('Health check stop failed');
    expect(logs.join('\n')).not.toContain('password');
  });

  it('keeps the existing drain, server-close and pool deadlines', async () => {
    const server = {
      close: vi.fn(() => {}), // callback never invoked
      closeIdleConnections: vi.fn(),
      closeAllConnections: vi.fn(),
    };
    const pool = fakePool({ end: vi.fn(() => new Promise(() => {})) });
    const stopHealthChecks = vi.fn();
    const exit = vi.fn();
    const logs = [];
    const shutdown = createShutdown({
      server,
      pool,
      stopHealthChecks,
      state: { shuttingDown: false },
      drainTimeoutMs: 50,
      serverCloseTimeoutMs: 50,
      poolCloseTimeoutMs: 100,
      exit,
      log: (line) => logs.push(line),
    });
    const started = Date.now();
    await shutdown('SIGTERM');
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(190); // 50 + 50 + 100, none skipped
    expect(elapsed).toBeLessThan(2000);
    expect(stopHealthChecks).toHaveBeenCalledTimes(1);
    expect(server.closeAllConnections).toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.join('\n')).toContain('Drain deadline exceeded');
    expect(logs.join('\n')).toContain('pool close deadline exceeded');
  });

  it('cancels a scheduled startup retry: no database check after shutdown', async () => {
    const { checker, handlers } = startupHandlers(async () => ({ healthy: false }));
    handlers.startStartupVerification();
    await vi.waitFor(() => expect(checker.check).toHaveBeenCalledTimes(1));
    // Control: without shutdown the retry would run after 20 ms.
    const exit = vi.fn();
    const shutdown = createShutdown({
      server: orderedServer([]),
      pool: fakePool(),
      stopHealthChecks: handlers.stop,
      state: { shuttingDown: false },
      exit,
      log: () => {},
    });
    await shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));

    expect(checker.check).toHaveBeenCalledTimes(1);
    expect(handlers.isLatched()).toBe(false);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('retries without shutdown (control for the cancellation test)', async () => {
    const { checker, handlers } = startupHandlers(async () => ({ healthy: false }));
    handlers.startStartupVerification();
    await vi.waitFor(() => expect(checker.check.mock.calls.length).toBeGreaterThanOrEqual(3));
    handlers.stop();
  });

  it('an in-flight startup check that finishes after shutdown neither retries nor latches', async () => {
    const pending = [];
    const { checker, handlers } = startupHandlers(
      () => new Promise((resolve) => pending.push(resolve))
    );
    handlers.startStartupVerification();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const shutdown = createShutdown({
      server: orderedServer([]),
      pool: fakePool(),
      stopHealthChecks: handlers.stop,
      state: { shuttingDown: false },
      exit: vi.fn(),
      log: () => {},
    });
    await shutdown('SIGTERM');
    pending[0]({ healthy: true }); // a success after stop must not latch
    await new Promise((r) => setTimeout(r, 100));

    expect(checker.check).toHaveBeenCalledTimes(1);
    expect(handlers.isLatched()).toBe(false);
  });

  it('stop() is idempotent', () => {
    const { checker, handlers } = startupHandlers(async () => ({ healthy: false }));
    handlers.stop();
    handlers.stop();
    handlers.startStartupVerification();
    expect(checker.check).not.toHaveBeenCalled();
  });
});
