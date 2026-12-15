/* WP-02H.3B matrix tests. Mocked pool, ephemeral ports. */
const { afterEach, describe, expect, it, vi } = require('vitest/dist/index.js');
const express = require('express');
const { mountHealthRoute } = require('./health');

let server;
let handlers;
async function start(pool, options = {}) {
  const app = express();
  handlers = mountHealthRoute(app, {
    pool,
    startupBackoffMs: [0, 5, 5, 5, 5],
    getToken: () => 'test-token',
    getPreviousToken: () => undefined,
    ...options,
  });
  await new Promise((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  return `http://127.0.0.1:${server.address().port}`;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function untilLatched(base) {
  for (let i = 0; i < 100; i += 1) {
    const res = await fetch(`${base}/healthz`);
    if (res.status === 200) return res;
    await wait(10);
  }
  throw new Error('never latched');
}
afterEach(async () => {
  vi.restoreAllMocks();
  if (handlers) handlers.stop();
  if (server) await new Promise((r) => server.close(r));
  server = undefined;
});

describe('WP-02H.3B', () => {
  it('latches after startup verification; idle proxy polls do zero DB queries', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    const base = await start(pool);
    const res = await untilLatched(base);
    expect(res.headers.get('x-health-contract')).toBe('2');
    const calls = pool.query.mock.calls.length;
    for (let i = 0; i < 50; i += 1) {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/livez`)).status).toBe(200);
    }
    expect(pool.query.mock.calls.length).toBe(calls);
  });

  it('DB failure immediately after startup: healthz stays latched, fresh readyz fails', async () => {
    let fail = false;
    const pool = {
      query: vi.fn(async () => {
        if (fail) throw new Error('down');
        return { rows: [] };
      }),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = await start(pool);
    await untilLatched(base);
    fail = true;
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    await wait(1100); // fresh rate-limit interval
    const res = await fetch(`${base}/readyz`, {
      headers: { 'x-readiness-token': 'test-token', 'x-readiness-nonce': 'nonce-abcdefghijklmnop' },
    });
    expect(res.status).toBe(503);
  });

  it('invalid/missing token: 404 marker, zero DB operations', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    const base = await start(pool);
    await untilLatched(base);
    const calls = pool.query.mock.calls.length;
    for (const headers of [{}, { 'x-readiness-token': 'wrong' }]) {
      const res = await fetch(`${base}/readyz`, { headers });
      expect(res.status).toBe(404);
      expect(res.headers.get('x-health-contract')).toBe('2');
    }
    expect(pool.query.mock.calls.length).toBe(calls);
  });

  it('missing server secret fails closed 503', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = await start(pool, { getToken: () => undefined });
    await untilLatched(base);
    const res = await fetch(`${base}/readyz`, {
      headers: { 'x-readiness-token': 'anything' },
    });
    expect(res.status).toBe(503);
  });

  it('fresh nonce echoes, bypasses cache, replay rejected, retry recovers', async () => {
    let fail = false;
    const pool = {
      query: vi.fn(async () => {
        if (fail) throw new Error('down');
        return { rows: [] };
      }),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = await start(pool);
    await untilLatched(base);
    await wait(1100);
    const h = (nonce) => ({ 'x-readiness-token': 'test-token', 'x-readiness-nonce': nonce });
    const ok = await fetch(`${base}/readyz`, { headers: h('nonce-1111111111111111') });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({ status: 'ok', contract: 2, nonce: 'nonce-1111111111111111' });
    expect(Math.abs(Date.now() - Date.parse(body.checked_at))).toBeLessThan(120000);
    const replay = await fetch(`${base}/readyz`, { headers: h('nonce-1111111111111111') });
    expect(replay.status).toBe(409);
    fail = true;
    await wait(1100);
    expect(
      (await fetch(`${base}/readyz`, { headers: h('nonce-2222222222222222') })).status
    ).toBe(503);
    fail = false;
    await wait(1100);
    expect(
      (await fetch(`${base}/readyz`, { headers: h('nonce-3333333333333333') })).status
    ).toBe(200);
  });

  it('startup recovers automatically when DB arrives late', async () => {
    let fail = true;
    const pool = {
      query: vi.fn(async () => {
        if (fail) throw new Error('suspended');
        return { rows: [] };
      }),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = await start(pool, { cacheMs: 10 });
    expect((await fetch(`${base}/healthz`)).status).toBe(503);
    fail = false;
    await untilLatched(base);
  });
});
