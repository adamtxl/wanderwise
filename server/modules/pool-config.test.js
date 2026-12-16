/*
  WP-01C pool configuration and resilience tests. Config building
  is pure; the acquisition test uses a real pg Pool pointed at a
  closed localhost port so no database is needed.
*/
// Vitest 1's bare require entry throws. Node 22.12+ can require its ESM entry.
const { describe, expect, it, vi } = require('vitest/dist/index.js');
const pg = require('pg');
const PgPool = require('pg-pool');
const { EventEmitter } = require('events');

const { buildPoolConfig } = require('./pool-config');
const { createHealthHandler } = require('./health');

describe('buildPoolConfig', () => {
  it('bounds pool size, idle time, and acquisition by default', () => {
    const config = buildPoolConfig({
      DATABASE_URL: 'postgres://example.invalid/db',
    });
    expect(config.max).toBe(10);
    expect(config.idleTimeoutMillis).toBe(30000);
    expect(config.connectionTimeoutMillis).toBe(5000);
    expect(config.keepAlive).toBe(true);
  });

  it('accepts environment overrides and rejects invalid values', () => {
    const config = buildPoolConfig({
      DATABASE_URL: 'postgres://example.invalid/db',
      PGPOOL_MAX: '4',
      PGPOOL_IDLE_TIMEOUT_MS: 'not-a-number',
      PGPOOL_CONNECTION_TIMEOUT_MS: '-5',
    });
    expect(config.max).toBe(4);
    expect(config.idleTimeoutMillis).toBe(30000);
    expect(config.connectionTimeoutMillis).toBe(5000);
  });

  it('rejects malformed, fractional, and out-of-bounds values', () => {
    const base = { DATABASE_URL: 'postgres://example.invalid/db' };
    for (const bad of [
      '100oops',
      '1.5',
      '5s',
      '-5',
      '0',
      '+5',
      ' 5',
      '5 ',
      '',
      '99999999999999999999',
    ]) {
      const config = buildPoolConfig({
        ...base,
        PGPOOL_MAX: bad,
        PGPOOL_IDLE_TIMEOUT_MS: bad,
        PGPOOL_CONNECTION_TIMEOUT_MS: bad,
      });
      expect(config.max).toBe(10);
      expect(config.idleTimeoutMillis).toBe(30000);
      expect(config.connectionTimeoutMillis).toBe(5000);
    }
    // Beyond safe bounds / Node timer range.
    expect(buildPoolConfig({ ...base, PGPOOL_MAX: '101' }).max).toBe(10);
    expect(
      buildPoolConfig({ ...base, PGPOOL_IDLE_TIMEOUT_MS: '2147483648' }).idleTimeoutMillis
    ).toBe(30000);
    expect(
      buildPoolConfig({ ...base, PGPOOL_CONNECTION_TIMEOUT_MS: '2147483648' })
        .connectionTimeoutMillis
    ).toBe(5000);
    // Boundary values accepted.
    expect(buildPoolConfig({ ...base, PGPOOL_MAX: '100' }).max).toBe(100);
    expect(
      buildPoolConfig({ ...base, PGPOOL_IDLE_TIMEOUT_MS: '2147483647' }).idleTimeoutMillis
    ).toBe(2147483647);
  });

  it('preserves TLS behavior unless verification is opted in', () => {
    const base = { DATABASE_URL: 'postgres://example.invalid/db' };
    expect(buildPoolConfig(base).ssl.rejectUnauthorized).toBe(false);
    expect(
      buildPoolConfig({
        ...base,
        DATABASE_SSL_REJECT_UNAUTHORIZED: 'true',
      }).ssl.rejectUnauthorized
    ).toBe(true);
  });

  it('keeps local development defaults without DATABASE_URL', () => {
    const config = buildPoolConfig({});
    expect(config.host).toBe('localhost');
    expect(config.database).toBe('WanderWise');
    expect(config.connectionTimeoutMillis).toBe(5000);
  });
});

describe('pool resilience', () => {
  it('idle-client errors are logged generically and do not crash', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = require('./pool');
    expect(() =>
      pool.emit('error', new Error('postgres://user:password@db.internal/prod'))
    ).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith('Idle database client error');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('password');
    errorSpy.mockRestore();
    await pool.end();
  });

  it('stalled acquisition/connection settles within the bound', async () => {
    const pool = new pg.Pool({
      host: '127.0.0.1',
      port: 1, // closed port: connection cannot succeed
      database: 'unreachable',
      max: 1,
      connectionTimeoutMillis: 300,
    });
    const started = Date.now();
    await expect(pool.query('SELECT 1')).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3000);
    await pool.end();
  });

  it('waiting client times out under pool exhaustion', async () => {
    class FakeClient extends EventEmitter {
      connect(cb) {
        cb(null);
      }
      end(cb) {
        if (cb) cb();
      }
    }
    const pool = new PgPool({ max: 1, connectionTimeoutMillis: 100, Client: FakeClient });
    const held = await pool.connect(); // exhaust the pool
    const started = Date.now();
    await expect(pool.connect()).rejects.toThrow(/timeout/i);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(Date.now() - started).toBeLessThan(3000);
    held.release();
    const recovered = await pool.connect(); // acquisition recovers
    recovered.release();
    await pool.end();
  });

  it('health recovers after pool failure settles', async () => {
    const pool = {
      query: vi
        .fn()
        .mockRejectedValueOnce(new Error('acquisition timeout'))
        .mockResolvedValue({ rows: [] }),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = createHealthHandler({ pool, timeoutMs: 100, cacheMs: 10, startupBackoffMs: [0, 5, 5] });
    const mockRes = () => ({
      code: null,
      set() {
        return this;
      },
      status(code) {
        this.code = code;
        return this;
      },
      json() {
        return this;
      },
    });

    const failed = mockRes();
    await handler({}, failed);
    expect(failed.code).toBe(503);

    let recovered;
    for (let i = 0; i < 50; i += 1) {
      recovered = mockRes();
      await handler({}, recovered);
      if (recovered.code === 200) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(recovered.code).toBe(200);
    vi.restoreAllMocks();
  });
});
