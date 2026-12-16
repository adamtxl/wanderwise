/*
  WP-01B health endpoint tests. The database pool is mocked; no real
  PostgreSQL connection is opened. Requests go to a throwaway Express
  app on an ephemeral 127.0.0.1 port, mounted the same way server.js
  mounts it: before any session or auth middleware.
*/
// Vitest 1's bare require entry throws. Node 22.12+ can require its ESM entry.
const { afterEach, describe, expect, it, vi } = require('vitest/dist/index.js');
const express = require('express');
const fs = require('fs');
const path = require('path');

const { createHealthHandler } = require('./health');

let server;

async function startApp(pool, options = {}) {
  const app = express();
  app.get('/healthz', createHealthHandler({ pool, startupBackoffMs: [0, 5, 5, 5], ...options }));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}/healthz`;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
});

describe('GET /healthz', () => {
  it('returns 200 ok when the database answers', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [{ '?column?': 1 }] })) };
    const url = await startApp(pool);

    const res = await fetch(url);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    // No session is created: no cookie is set.
    expect(res.headers.get('set-cookie')).toBeNull();
    // Lightweight bounded query only.
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenCalledWith({
      text: 'SELECT 1',
      query_timeout: 2000,
    });
  });

  it('returns 503 without leaking details when the database fails', async () => {
    const secret = 'postgres://user:password@db.internal:5432/prod';
    const pool = {
      query: vi.fn(async () => {
        throw new Error(`connect failed ${secret}`);
      }),
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = await startApp(pool);

    const res = await fetch(url);
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toEqual({ status: 'unavailable' });
    expect(body).not.toContain(secret);
    expect(body).not.toContain('password');
    expect(body).not.toContain('stack');
    expect(res.headers.get('set-cookie')).toBeNull();
    // Log line is generic and carries no error details.
    expect(errorSpy).toHaveBeenCalledWith('Health check failed');
  });

  it('returns 503 when the database query exceeds the bound', async () => {
    const pool = { query: vi.fn(() => new Promise(() => {})) };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = await startApp(pool, { timeoutMs: 50 });

    const started = Date.now();
    const res = await fetch(url);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('caches briefly so public traffic cannot amplify database load', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    const url = await startApp(pool);

    const first = await fetch(url);
    const second = await fetch(url);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('bounds outstanding work during a stall, then recovers on late completion', async () => {
    let settle;
    const pool = {
      query: vi.fn(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          })
      ),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = await startApp(pool, { timeoutMs: 30, cacheMs: 1000 });

    // Four check cycles during the stall: each returns bounded 503,
    // but only one database operation is ever outstanding.
    for (let cycle = 0; cycle < 4; cycle += 1) {
      const res = await fetch(url);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: 'unavailable' });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(pool.query).toHaveBeenCalledTimes(1);

    // Late completion is honored: the next check reports healthy
    // without issuing another query.
    settle({ rows: [] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const recovered = await fetch(url);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ status: 'ok' });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('retries after a stalled check settles as failure', async () => {
    let settle;
    const pool = {
      query: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              settle = reject;
            })
        )
        .mockResolvedValue({ rows: [] }),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = await startApp(pool, { timeoutMs: 30, cacheMs: 10 });

    const stalled = await fetch(url);
    expect(stalled.status).toBe(503);
    expect(pool.query).toHaveBeenCalledTimes(1);

    // The stalled operation settles as failure; after the cache
    // interval the next check retries and recovers. No permanently
    // stuck unhealthy state.
    settle(new Error('connection lost'));
    // Poll past the cache interval instead of assuming a fixed
    // delay, so scheduling jitter cannot flake this assertion.
    let recovered;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      recovered = await fetch(url);
      if (recovered.status === 200) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ status: 'ok' });
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('does not accumulate timers or reactions after the deadline', async () => {
    let settle;
    const pool = {
      query: vi.fn(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          })
      ),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = createHealthHandler({ pool, timeoutMs: 30, cacheMs: 1000 });
    const mockRes = () => ({
      code: null,
      body: null,
      set() {
        return this;
      },
      status(code) {
        this.code = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    });

    // First request starts the operation and times out at deadline.
    const first = mockRes();
    await handler({}, first);
    expect(first.code).toBe(503);
    expect(pool.query).toHaveBeenCalledTimes(1);

    // Deterministic retention proxy: count timers created by
    // repeated timed-out requests. With a shared bounded response
    // promise and immediate post-deadline 503s, none are created,
    // and no new race/reaction attaches to the unresolved query.
    const realSetTimeout = global.setTimeout;
    let timersCreated = 0;
    global.setTimeout = (...args) => {
      timersCreated += 1;
      return realSetTimeout(...args);
    };
    try {
      for (let i = 0; i < 200; i += 1) {
        const res = mockRes();
        await handler({}, res);
        expect(res.code).toBe(503);
        expect(res.body).toEqual({ status: 'unavailable' });
      }
    } finally {
      global.setTimeout = realSetTimeout;
    }
    expect(timersCreated).toBe(0);
    expect(pool.query).toHaveBeenCalledTimes(1);

    // Recovery upon settlement still works.
    settle({ rows: [] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const recovered = mockRes();
    await handler({}, recovered);
    expect(recovered.code).toBe(200);
    expect(recovered.body).toEqual({ status: 'ok' });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('is mounted before session and passport middleware', () => {
    // The mount lives in server.js today and moves to server/app.js
    // with the WW-02B.2 extraction. Accept either location, but the
    // mount must precede session/passport/static in that file.
    const candidates = ['server.js', 'app.js']
      .map((name) => path.join(__dirname, '..', name))
      .filter((file) => fs.existsSync(file))
      .map((file) => fs.readFileSync(file, 'utf8'));
    const source = candidates.find((text) => text.includes('mountHealthRoute'));
    expect(source).toBeDefined();
    const healthMount = source.indexOf('mountHealthRoute(app');
    expect(healthMount).toBeGreaterThan(-1);
    for (const marker of [
      'app.use(sessionMiddleware)',
      'app.use(passport.initialize())',
      'express.static',
    ]) {
      const index = source.indexOf(marker);
      if (index !== -1) {
        expect(healthMount).toBeLessThan(index);
      }
    }
  });
});
