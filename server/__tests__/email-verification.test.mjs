/* global Buffer, console, process, Response, setTimeout */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// WW-02B.2 email verification: unit and router tests with a mocked database
// (helpers/fake-verification-db.mjs), injected email transports and synthetic
// data only. No database connection, no network and no real email: the real
// pool's query and connect are replaced with throwing functions before any
// router is loaded, and every send goes through an injected transport.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { clockText, createFakeDb, FAKE_EPOCH } from './helpers/fake-verification-db.mjs';
import { listen, send } from './helpers/http.mjs';
import {
  isLoopbackServerAddress as pgLoopback,
  loadSyntheticPgConfig,
  PG_OVERRIDE_VARS,
  validateSyntheticUrl,
} from './helpers/pg-synthetic.mjs';

// REQ-24: this file loads the router, so it refuses to run with DATABASE_URL
// set, before the pool or anything else is required.
if (process.env.DATABASE_URL !== undefined) {
  throw new Error('email-verification.test.mjs refuses to run with DATABASE_URL set');
}

const require = createRequire(import.meta.url);

// --- Fail-safe: the real pool can never be used ------------------------------
const realPoolCalls = { query: 0, connect: 0 };
const pool = require('../modules/pool.js');
pool.query = () => {
  realPoolCalls.query += 1;
  throw new Error('real pool.query must never run in these tests');
};
pool.connect = () => {
  realPoolCalls.connect += 1;
  throw new Error('real pool.connect must never run in these tests');
};

const express = require('express');
const verification = require('../modules/email-verification.js');
const { createIpRateLimiter, clientKey } = require('../modules/ip-rate-limit.js');
const { readAppOrigin, buildVerificationUrl } = require('../modules/app-origin.js');
const template = require('../email/templates/emailVerification.js');
const { sendEmail: realSendEmail } = require('../email/emailService.js');
const { createEmailVerificationRouter } = require('../routes/email-verification.router.js');
const verifyScript = require('../../scripts/verify-synthetic-db.js');

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_DIR = path.resolve(SERVER_DIR, '..');

const MOUNT = '/api/user/email-verification';
const APP_ORIGIN = 'http://localhost:5173';
const RECIPIENT = 'synthetic.traveler@example.test';
const addressFor = (id) => (id === 1 ? RECIPIENT : `synthetic.user${id}@example.test`);
const ALLOWLIST = Array.from({ length: 80 }, (_, i) => addressFor(i + 1)).join(',');
const SENTINEL = 'SENTINEL_ww02b2_9f3c';

const baseEnv = (overrides = {}) => ({
  NODE_ENV: 'development',
  EMAIL_VERIFICATION_ENABLED: 'true',
  APP_ORIGIN,
  EMAIL_DELIVERY: 'resend',
  RESEND_API_KEY: 're_synthetic_unit_key_0001',
  EMAIL_FROM: 'WanderWise <notify@example.test>',
  EMAIL_DEV_ALLOWED_RECIPIENTS: ALLOWLIST,
  ...overrides,
});

const transportReturning = (status, body = { id: 'msg_synthetic_1' }, headers = {}) =>
  vi.fn(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  );

const sentMessage = (transport, call = 0) => JSON.parse(transport.mock.calls[call][1].body);
const tokenFrom = (transport, call = 0) => {
  const match = sentMessage(transport, call).text.match(/#token=([A-Za-z0-9_-]{43})\n/);
  return match[1];
};
const sha256 = (value) => createHash('sha256').update(value, 'ascii').digest();
const randomCanonicalToken = () => randomBytes(32).toString('base64url');

const INVALID_TOKEN_BODY = {
  code: 'INVALID_TOKEN',
  message: 'This verification link is invalid or has expired',
};

// --- Console capture -----------------------------------------------------------
let consoleSpies = [];
const consoleLines = () =>
  consoleSpies
    .flatMap((spy) => spy.mock.calls)
    .map((args) => args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));
const outcomeLines = () => consoleLines().filter((line) => line.startsWith('[email-verification]'));

// --- Harness -----------------------------------------------------------------------
const realSweep = verification.sweepExpired;
let sweepSpy;
let openServers = [];

beforeEach(() => {
  consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {})
  );
  // The sweep is a no-op unless a test turns it on, so statement logs only
  // hold the request's own statements.
  sweepSpy = vi.spyOn(verification, 'sweepExpired').mockImplementation(async () => {});
});

afterEach(async () => {
  for (const server of openServers) await server.close();
  openServers = [];
  vi.restoreAllMocks();
  expect(realPoolCalls).toEqual({ query: 0, connect: 0 });
});

async function harness({
  env = baseEnv(),
  transport = transportReturning(200),
  sendEmail,
  users = [[1, { email: RECIPIENT }]],
  trustProxy = false,
} = {}) {
  const db = createFakeDb();
  for (const [id, fields] of users) db.addUser(id, fields);
  const events = [];
  const transportStates = [];
  const sendSpy = vi.fn((message, options) => {
    transportStates.push({ ...db.counters });
    return (sendEmail ?? realSendEmail)(message, options);
  });
  const loginSpy = vi.fn();
  const ev = createEmailVerificationRouter({ pool: db.pool, sendEmail: sendSpy, env, transport });

  const app = express();
  if (trustProxy) app.set('trust proxy', true);
  app.use((req, res, next) => {
    res.on('finish', () => events.push('finish'));
    next();
  });
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(MOUNT, ev.bodyErrorHandler);
  app.use(MOUNT, ev.disabledGate);
  // Stands in for passport: the x-test-user header names the session user.
  app.use((req, res, next) => {
    const id = req.get('x-test-user');
    req.user = id ? { id: Number(id) } : undefined;
    req.isAuthenticated = () => req.user !== undefined;
    req.login = loginSpy;
    req.logIn = loginSpy;
    next();
  });
  app.use(MOUNT, ev.router);

  const server = await listen(app);
  openServers.push(server);
  const responses = [];
  const call = async (options) => {
    const res = await send(server.port, options);
    responses.push(res);
    return res;
  };
  return {
    db,
    ev,
    env,
    transport,
    sendSpy,
    loginSpy,
    events,
    transportStates,
    responses,
    call,
    request: (userId = 1, { headers = {}, json = {} } = {}) =>
      call({
        method: 'POST',
        path: `${MOUNT}/request`,
        headers: {
          'x-test-user': String(userId),
          'X-Expected-User-Id': String(userId),
          ...headers,
        },
        json,
      }),
    confirm: (json, headers = {}) =>
      call({ method: 'POST', path: `${MOUNT}/confirm`, headers, json }),
  };
}

const waitFor = async (predicate, label = 'condition') => {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

const ISSUE_KEYS = [
  'begin',
  'lockTimeout',
  'lockUserForIssue',
  'clock',
  'deleteOldRequests',
  'countRequests',
  'insertRequest',
  'upsertToken',
  'commit',
];
const COMPENSATE_KEYS = ['begin', 'lockUserForCompensation', 'deleteIssuedToken', 'commit'];
const REDEEM_KEYS = [
  'findToken',
  'begin',
  'lockTimeout',
  'lockUserForRedeem',
  'consumeToken',
  'markVerified',
  'commit',
];

// ===========================================================================
describe('token format (REQ-4, AC-4)', () => {
  it('issues 43-character canonical base64url tokens and stores sha256 only', () => {
    const seen = new Set();
    for (let i = 0; i < 300; i += 1) {
      const { token, tokenHash } = verification.generateToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
      expect(token).toHaveLength(43);
      expect(verification.isCanonicalToken(token)).toBe(true);
      expect(Buffer.isBuffer(tokenHash)).toBe(true);
      expect(tokenHash).toHaveLength(32);
      expect(tokenHash.equals(sha256(token))).toBe(true);
      expect(verification.hashToken(token).equals(tokenHash)).toBe(true);
      seen.add(token);
    }
    expect(seen.size).toBe(300);
  });

  const valid = randomCanonicalToken();
  it.each([
    ['too short', valid.slice(0, 42)],
    ['too long', `${valid}A`],
    ['a non-canonical last character', `${valid.slice(0, 42)}B`],
    ['another non-canonical last character', `${valid.slice(0, 42)}z`],
    ['a "+"', `+${valid.slice(1)}`],
    ['a "/"', `/${valid.slice(1)}`],
    ['a "."', `.${valid.slice(1)}`],
    ['padding', `${valid}=`],
    ['padding inside the length', `${valid.slice(0, 42)}=`],
    ['a space', ` ${valid.slice(1)}`],
    ['a non-ASCII letter', `é${valid.slice(1)}`],
    ['the empty string', ''],
    ['a number', 42],
    ['null', null],
    ['undefined', undefined],
    ['an array', [valid]],
    ['an object', { token: valid }],
    ['a boxed string', Object(valid)],
  ])('rejects %s', (_label, value) => {
    expect(verification.isCanonicalToken(value)).toBe(false);
  });

  it('accepts every canonical last character', () => {
    for (const last of 'AEIMQUYcgkosw048') {
      expect(verification.isCanonicalToken(`${valid.slice(0, 42)}${last}`)).toBe(true);
    }
  });

  it('the token module loads neither pool.js nor server/email', () => {
    const source = fs.readFileSync(path.join(SERVER_DIR, 'modules/email-verification.js'), 'utf8');
    const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    expect(requires).toEqual(['node:crypto']);
  });
});

// ===========================================================================
describe('APP_ORIGIN (REQ-11, AC-13)', () => {
  it.each(
    [
      ['http://localhost:5173', 'development', 'http://localhost:5173'],
      ['http://localhost:5173/', 'development', 'http://localhost:5173'],
      ['https://app.example.test', 'production', 'https://app.example.test'],
      ['https://app.example.test/', 'production', 'https://app.example.test'],
      ['http://127.0.0.1:5173', 'development', 'http://127.0.0.1:5173'],
      ['http://[::1]:5173', 'test', 'http://[::1]:5173'],
      ['https://app.example.test', 'development', 'https://app.example.test'],
      // Equivalent spellings of one origin (R6): normalized to url.origin.
      ['uppercase host', 'https://App.Example.TEST', 'production', 'https://app.example.test'],
      ['uppercase scheme', 'HTTPS://app.example.test', 'production', 'https://app.example.test'],
      ['default port', 'https://app.example.test:443', 'production', 'https://app.example.test'],
      [
        'default port and slash',
        'https://app.example.test:443/',
        'production',
        'https://app.example.test',
      ],
      [
        'explicit port',
        'https://app.example.test:8443',
        'production',
        'https://app.example.test:8443',
      ],
      [
        'punycode host',
        'https://xn--bcher-kva.example',
        'production',
        'https://xn--bcher-kva.example',
      ],
      ['uppercase localhost', 'http://LOCALHOST:5173', 'development', 'http://localhost:5173'],
      ['long-form ::1', 'http://[0:0:0:0:0:0:0:1]:5173', 'development', 'http://[::1]:5173'],
      ['http default port', 'http://localhost:80', 'development', 'http://localhost'],
    ].map((row) => (row.length === 3 ? [row[0], ...row] : row))
  )('accepts %s: %s (%s)', (_label, value, nodeEnv, origin) => {
    expect(readAppOrigin({ APP_ORIGIN: value, NODE_ENV: nodeEnv })).toEqual({ ok: true, origin });
  });

  it('a link built from an equivalent spelling uses the canonical origin', () => {
    const origin = readAppOrigin({
      APP_ORIGIN: 'HTTPS://App.Example.TEST:443/',
      NODE_ENV: 'production',
    });
    const token = randomCanonicalToken();
    expect(buildVerificationUrl(origin.origin, token)).toBe(
      `https://app.example.test/verify-email#token=${token}`
    );
  });

  it.each([
    ['unset', undefined, 'development'],
    ['empty', '', 'development'],
    ['not a URL', 'not a url', 'development'],
    ['no scheme', 'localhost:5173', 'development'],
    ['another scheme', 'ftp://app.example.test', 'development'],
    ['javascript:', 'javascript:alert(1)', 'development'],
    ['a path', 'https://app.example.test/app', 'development'],
    ['a query', 'https://app.example.test/?x=1', 'development'],
    ['an empty query', 'https://app.example.test?', 'development'],
    ['a fragment', 'https://app.example.test/#x', 'development'],
    ['an empty fragment', 'https://app.example.test#', 'development'],
    ['credentials', 'https://user:pw@app.example.test', 'development'],
    ['a user name', 'https://user@app.example.test', 'development'],
    ['surrounding space', ' https://app.example.test', 'development'],
    ['a trailing newline', 'https://app.example.test\n', 'development'],
    ['uppercase HTTP for a non-loopback host', 'HTTP://app.example.test', 'development'],
    ['uppercase HTTP in production', 'HTTP://localhost:5173', 'production'],
    ['a dot segment', 'https://app.example.test/.', 'production'],
    ['an encoded dot segment', 'https://app.example.test/%2e', 'production'],
    ['two slashes', 'https://app.example.test//', 'production'],
    ['a backslash', 'https://app.example.test\\', 'production'],
    ['a backslash authority trick', 'https://app.example.test\\@evil.example', 'production'],
    ['an empty fragment after a slash', 'https://app.example.test/#', 'production'],
    ['a tab', 'https://app.example.test\t', 'production'],
    ['a non-ASCII host', 'https://b\u00fccher.example', 'production'],
    ['no host', 'https://:443', 'production'],
    ['a hex port', 'https://app.example.test:0x1bb', 'production'],
    ['no slashes', 'https:app.example.test', 'production'],
    ['http in production', 'http://app.example.test', 'production'],
    ['http localhost in production', 'http://localhost:5173', 'production'],
    ['http for a non-loopback host', 'http://app.example.test', 'development'],
    ['http for a LAN address', 'http://192.168.1.20:5173', 'development'],
  ])('rejects %s', (_label, value, nodeEnv) => {
    expect(readAppOrigin({ APP_ORIGIN: value, NODE_ENV: nodeEnv })).toEqual({ ok: false });
  });

  it('builds the link with the token in the fragment', () => {
    const token = randomCanonicalToken();
    expect(buildVerificationUrl(APP_ORIGIN, token)).toBe(
      `${APP_ORIGIN}/verify-email#token=${token}`
    );
    expect(() => buildVerificationUrl(APP_ORIGIN, 'short')).toThrow(TypeError);
  });

  it('the origin module never reads request headers', () => {
    const source = fs.readFileSync(path.join(SERVER_DIR, 'modules/app-origin.js'), 'utf8');
    const code = source.replace(/^\s*\/\/.*$/gm, '');
    // url.hostname (of the parsed APP_ORIGIN) is fine; req.hostname is not.
    expect(code).not.toMatch(/req\.|headers|forwarded|\bhost\b/i);
  });

  it('the emailed link uses APP_ORIGIN even with attacker-controlled Host headers', async () => {
    const h = await harness();
    const res = await h.request(1, {
      headers: {
        Host: 'evil.example.test',
        'X-Forwarded-Host': 'evil.example.test',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://evil.example.test',
      },
    });
    expect(res.status).toBe(202);
    const { text, html } = sentMessage(h.transport);
    const token = tokenFrom(h.transport);
    const url = `${APP_ORIGIN}/verify-email#token=${token}`;
    expect(text.split('\n')).toContain(url);
    expect(html).toContain(`href="${url}"`);
    expect(`${text}${html}`).not.toContain('evil.example.test');
  });

  it.each([
    ['unset', undefined],
    ['a path', 'http://localhost:5173/app'],
    ['credentials', 'http://user:pw@localhost:5173'],
    ['not a URL', 'localhost'],
  ])('an invalid APP_ORIGIN (%s) is 503 with no SQL and no send', async (_label, value) => {
    const h = await harness({ env: baseEnv({ APP_ORIGIN: value }) });
    const res = await h.request();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      code: 'EMAIL_UNAVAILABLE',
      message: 'Email verification is temporarily unavailable',
    });
    expect(h.db.log).toEqual([]);
    expect(h.sendSpy).not.toHaveBeenCalled();
    expect(h.transport).not.toHaveBeenCalled();
  });

  it('http APP_ORIGIN in production is 503', async () => {
    const h = await harness({
      env: baseEnv({ NODE_ENV: 'production', APP_ORIGIN: 'http://app.example.test' }),
    });
    const res = await h.request();
    expect(res.status).toBe(503);
    expect(h.db.log).toEqual([]);
  });
});

// ===========================================================================
describe('IP limiter and clientKey (REQ-10, D-4)', () => {
  it('is a sliding window with Retry-After from the oldest attempt', () => {
    let time = 0;
    const limiter = createIpRateLimiter({ max: 3, windowMs: 10_000, now: () => time });
    expect(limiter.tryAcquire('a').ok).toBe(true);
    time = 4000;
    expect(limiter.tryAcquire('a').ok).toBe(true);
    expect(limiter.tryAcquire('a').ok).toBe(true);
    expect(limiter.tryAcquire('a')).toEqual({ ok: false, retryAfterSeconds: 6 });
    time = 10_000; // the first attempt has expired
    expect(limiter.tryAcquire('a').ok).toBe(true);
    expect(limiter.tryAcquire('a')).toEqual({ ok: false, retryAfterSeconds: 4 });
    expect(limiter.tryAcquire('b').ok).toBe(true);
  });

  it('evicts the least recently used key when full', () => {
    let time = 0;
    const now = () => time;
    const limiter = createIpRateLimiter({ max: 1, windowMs: 60_000, maxEntries: 3, now });
    for (const key of ['a', 'b', 'c']) expect(limiter.tryAcquire(key).ok).toBe(true);
    expect(limiter.tryAcquire('b').ok).toBe(false); // refreshes b
    expect(limiter.tryAcquire('d').ok).toBe(true); // evicts a, the oldest
    expect(limiter.size()).toBe(3);
    expect(limiter.has('a')).toBe(false);
    expect(['b', 'c', 'd'].every((key) => limiter.has(key))).toBe(true);
    expect(limiter.tryAcquire('a').ok).toBe(true); // a starts over, evicting c
    expect(limiter.has('c')).toBe(false);
    expect(limiter.size()).toBe(3);
  });

  it('acquires synchronously', () => {
    const limiter = createIpRateLimiter({ max: 1, windowMs: 1000 });
    const first = limiter.tryAcquire('x');
    expect(first).not.toBeInstanceOf(Promise);
    expect(limiter.tryAcquire('x').ok).toBe(false);
  });

  it.each([
    ['IPv4', '203.0.113.7', 'ip4:203.0.113.7'],
    ['IPv4-mapped IPv6', '::ffff:203.0.113.7', 'ip4:203.0.113.7'],
    ['IPv6 loopback', '::1', 'ip6:0:0:0:0::/64'],
    ['IPv6', '2001:db8:1:2:aaaa::1', 'ip6:2001:db8:1:2::/64'],
    ['IPv6 same /64', '2001:0db8:0001:0002:ffff:ffff:ffff:ffff', 'ip6:2001:db8:1:2::/64'],
    ['IPv6 with a zone', 'fe80::1%eth0', 'ip6:fe80:0:0:0::/64'],
    ['missing', undefined, 'ip:unknown'],
    ['garbage', 'not-an-ip', 'ip:unknown'],
  ])('keys %s', (_label, ip, key) => {
    expect(clientKey({ ip })).toBe(key);
  });

  it('a different /64 is a different key', () => {
    expect(clientKey({ ip: '2001:db8:1:3::1' })).not.toBe(clientKey({ ip: '2001:db8:1:2::1' }));
  });

  it('reads only req.ip, never X-Forwarded-For', () => {
    const req = {
      ip: '198.51.100.4',
      headers: { 'x-forwarded-for': '203.0.113.99' },
      get: () => '203.0.113.99',
    };
    expect(clientKey(req)).toBe('ip4:198.51.100.4');
    const source = fs.readFileSync(path.join(SERVER_DIR, 'modules/ip-rate-limit.js'), 'utf8');
    const code = source.replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/headers|forwarded|req\.get|socket/i);
  });

  it('/request allows 20 attempts per IP, then 429 with Retry-After', async () => {
    const h = await harness({ users: [[1, { email: null }]] });
    for (let i = 0; i < 20; i += 1) {
      expect((await h.request()).status).toBe(409);
    }
    const res = await h.request();
    expect(res.status).toBe(429);
    expect(res.body).toEqual({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many requests. Please try again later.',
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(3600);
  });

  it('/confirm allows 30 attempts per IP, then 429', async () => {
    const h = await harness();
    for (let i = 0; i < 30; i += 1) {
      expect((await h.confirm({ token: 'nope' })).status).toBe(400);
    }
    const res = await h.confirm({ token: 'nope' });
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(900);
    expect(h.db.log).toEqual([]);
  });

  it('each router factory has its own single limiter per path', async () => {
    const a = createEmailVerificationRouter({ pool: createFakeDb().pool, env: baseEnv() });
    const b = createEmailVerificationRouter({ pool: createFakeDb().pool, env: baseEnv() });
    expect(a.internals.confirmLimiter).not.toBe(b.internals.confirmLimiter);
    expect(a.internals.clientKey).toBe(clientKey);
  });
});

// ===========================================================================
describe('issuance (REQ-5, REQ-6, AC-4, AC-12)', () => {
  it('accepted: 202, one token, one request row, exact statement order', async () => {
    const h = await harness();
    const res = await h.request();
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted', expiresInMinutes: 30 });
    expect(h.db.keys()).toEqual(ISSUE_KEYS);
    expect(h.transport).toHaveBeenCalledTimes(1);

    const token = tokenFrom(h.transport);
    expect(verification.isCanonicalToken(token)).toBe(true);
    const row = h.db.state.tokens.get(1);
    expect(row.token_hash.equals(sha256(token))).toBe(true);
    expect(row.token_hash).toHaveLength(32);
    expect(row.email).toBe(RECIPIENT);
    expect(row.expires_at - row.created_at).toBe(30 * 60 * 1000);
    expect(row.created_at.getTime()).toBe(FAKE_EPOCH);
    expect(h.db.state.requests).toHaveLength(1);
    expect(h.db.state.requests[0].requested_at.getTime()).toBe(FAKE_EPOCH);

    // Neither the raw token nor the URL is stored anywhere.
    const stored = inspect(h.db.state, { depth: 5 });
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('verify-email');
    expect(h.db.log.flatMap((e) => e.params).some((p) => p === token)).toBe(false);
  });

  it('sends exactly once, to the stored address, with nothing held', async () => {
    const h = await harness();
    await h.request(1, { json: { email: 'attacker@example.test', to: 'attacker@example.test' } });
    expect(h.sendSpy).toHaveBeenCalledTimes(1);
    const [message, options] = h.sendSpy.mock.calls[0];
    expect(message.to).toBe(RECIPIENT);
    expect(message.subject).toBe('Verify your WanderWise email address');
    expect(message.idempotencyKey).toMatch(/^email-verification-[0-9a-f-]{36}$/);
    // Default redacting logger: no logger option.
    expect(Object.keys(options).sort()).toEqual(['env', 'transport']);
    expect(sentMessage(h.transport).to).toEqual([RECIPIENT]);
    expect(h.transportStates).toEqual([
      expect.objectContaining({ checkedOut: 0, openTransactions: 0, releasedInTransaction: 0 }),
    ]);
  });

  it('fresh idempotency keys per request', async () => {
    const h = await harness();
    await h.request();
    h.db.advance(61_000);
    await h.request();
    const keys = h.sendSpy.mock.calls.map(([message]) => message.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it('log mode: 202 logged, no transport call', async () => {
    const h = await harness({ env: baseEnv({ EMAIL_DELIVERY: 'log' }) });
    const res = await h.request();
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'logged', expiresInMinutes: 30 });
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.db.state.tokens.size).toBe(1);
  });

  const networkError = () =>
    vi.fn(async () => {
      throw new TypeError('synthetic network failure');
    });
  it.each([
    ['a network error', networkError],
    ['a 500', () => transportReturning(500, { message: 'down' })],
    ['a 503', () => transportReturning(503, { message: 'down' })],
    ['a malformed 2xx', () => transportReturning(200, { nope: true })],
    ['a non-JSON 2xx', () => transportReturning(200, 'not json')],
  ])('ambiguous (%s): 202 unconfirmed, token kept, one call', async (_label, make) => {
    const h = await harness({ transport: make() });
    const res = await h.request();
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'unconfirmed', expiresInMinutes: 30 });
    expect(h.transport).toHaveBeenCalledTimes(1);
    expect(h.db.state.tokens.size).toBe(1);
    expect(h.db.state.requests).toHaveLength(1);
    expect(h.db.keys()).toEqual(ISSUE_KEYS);
  });

  it('a timeout result is unconfirmed too', async () => {
    const h = await harness({
      sendEmail: async () => ({ ok: false, code: 'timeout', retryable: false, ambiguous: true }),
    });
    const res = await h.request();
    expect(res.body).toEqual({ status: 'unconfirmed', expiresInMinutes: 30 });
    expect(h.db.state.tokens.size).toBe(1);
  });

  it.each([
    [401, 502, 'EMAIL_SEND_FAILED'],
    [403, 502, 'EMAIL_SEND_FAILED'],
    [400, 502, 'EMAIL_SEND_FAILED'],
    [422, 502, 'EMAIL_SEND_FAILED'],
  ])('provider %i: %i %s, only this token deleted', async (providerStatus, status, code) => {
    const h = await harness({
      transport: transportReturning(providerStatus, { message: 'no' }),
      users: [
        [1, { email: RECIPIENT }],
        [2, { email: addressFor(2) }],
      ],
    });
    // Another user's token must survive.
    h.db.state.tokens.set(2, {
      user_id: 2,
      token_hash: sha256(randomCanonicalToken()),
      email: addressFor(2),
      created_at: new Date(FAKE_EPOCH),
      expires_at: new Date(FAKE_EPOCH + 30 * 60 * 1000),
    });
    const res = await h.request();
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
    expect(h.db.state.tokens.has(1)).toBe(false);
    expect(h.db.state.tokens.has(2)).toBe(true);
    // The rate-limit slot is kept.
    expect(h.db.state.requests).toHaveLength(1);
    expect(h.db.keys()).toEqual([...ISSUE_KEYS, ...COMPENSATE_KEYS]);
    const deleteCall = h.db.log.find((e) => e.key === 'deleteIssuedToken');
    expect(deleteCall.params[0]).toBe(1);
    expect(deleteCall.params[1].equals(sha256(tokenFrom(h.transport)))).toBe(true);
  });

  it.each([
    ['a provider Retry-After', { 'retry-after': '120' }, '120'],
    ['a huge Retry-After (capped)', { 'retry-after': '999999' }, '3600'],
    ['a provider Retry-After of 0 (kept, R6)', { 'retry-after': '0' }, '0'],
    ['an unparseable Retry-After', { 'retry-after': 'soon' }, '60'],
    ['no Retry-After', {}, '60'],
  ])('provider 429 with %s: 503 EMAIL_SEND_FAILED', async (_label, headers, expected) => {
    const h = await harness({ transport: transportReturning(429, { message: 'slow' }, headers) });
    const res = await h.request();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('EMAIL_SEND_FAILED');
    expect(res.headers['retry-after']).toBe(expected);
    expect(h.db.state.tokens.size).toBe(0);
    expect(h.db.state.requests).toHaveLength(1);
  });

  it.each(['not_configured', 'invalid_config', 'test_transport_required', 'recipient_not_allowed'])(
    'a %s result is 503 EMAIL_UNAVAILABLE and deletes the token',
    async (code) => {
      const h = await harness({
        sendEmail: async () => ({ ok: false, code, retryable: false, ambiguous: false }),
      });
      const res = await h.request();
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('EMAIL_UNAVAILABLE');
      expect(h.db.state.tokens.size).toBe(0);
      expect(h.db.state.requests).toHaveLength(1);
    }
  );

  it('a recipient off the allowlist is 503 through the real service', async () => {
    const h = await harness({ env: baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: 'x@example.test' }) });
    const res = await h.request();
    expect(res.status).toBe(503);
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.db.state.tokens.size).toBe(0);
  });

  it('a missing transport in a test run is 503 through the real service', async () => {
    const db = createFakeDb();
    db.addUser(1, { email: RECIPIENT });
    const ev = createEmailVerificationRouter({ pool: db.pool, env: baseEnv() });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: 1 };
      req.isAuthenticated = () => true;
      next();
    });
    app.use(MOUNT, ev.router);
    const server = await listen(app);
    openServers.push(server);
    const res = await send(server.port, {
      method: 'POST',
      path: `${MOUNT}/request`,
      headers: { 'X-Expected-User-Id': '1' },
      json: {},
    });
    expect(res.status).toBe(503);
    expect(db.state.tokens.size).toBe(0);
  });

  it('invalid_message is 500 and deletes the token', async () => {
    const result = { ok: false, code: 'invalid_message', retryable: false, ambiguous: false };
    const h = await harness({ sendEmail: async () => result });
    const res = await h.request();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'SERVER_ERROR', message: 'Something went wrong' });
    expect(h.db.state.tokens.size).toBe(0);
  });

  it('a sendEmail that rejects is treated as unconfirmed', async () => {
    const h = await harness({
      sendEmail: async () => {
        throw new Error(SENTINEL);
      },
    });
    const res = await h.request();
    expect(res.body).toEqual({ status: 'unconfirmed', expiresInMinutes: 30 });
    expect(h.db.state.tokens.size).toBe(1);
    expect(consoleLines().join('\n')).not.toContain(SENTINEL);
  });

  it.each([
    ['delivery unset', { EMAIL_DELIVERY: undefined }],
    ['delivery disabled', { EMAIL_DELIVERY: 'disabled' }],
    ['no API key', { RESEND_API_KEY: undefined }],
    ['a malformed sender', { EMAIL_FROM: 'a..b@example.test' }],
    [
      'log mode in production',
      { EMAIL_DELIVERY: 'log', NODE_ENV: 'production', APP_ORIGIN: 'https://app.example.test' },
    ],
  ])('disabled or invalid email config (%s): 503, no SQL, no send', async (_label, overrides) => {
    const h = await harness({ env: baseEnv(overrides) });
    const res = await h.request();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('EMAIL_UNAVAILABLE');
    expect(h.db.log).toEqual([]);
    expect(h.sendSpy).not.toHaveBeenCalled();
    expect(h.transport).not.toHaveBeenCalled();
  });

  it('no response body says sent or delivered', async () => {
    const outcomes = [
      transportReturning(200),
      transportReturning(401),
      transportReturning(429),
      transportReturning(503),
    ];
    const bodies = [];
    for (const transport of outcomes) {
      const h = await harness({ transport });
      bodies.push((await h.request()).text);
    }
    for (const text of bodies) expect(text).not.toMatch(/sent|deliver/i);
  });
});

// ===========================================================================
describe('issuance preconditions (AC-7, AC-8)', () => {
  const VERIFIED_USER = { email: RECIPIENT, email_verified_at: new Date(FAKE_EPOCH) };
  const EMAIL_REQUIRED = {
    code: 'EMAIL_REQUIRED',
    message: 'Add an email address to your profile first',
  };
  const EMAIL_UNSUPPORTED = {
    code: 'EMAIL_UNSUPPORTED',
    message: 'This email address cannot be verified',
  };
  it.each([
    ['already verified', VERIFIED_USER, 200, { status: 'already_verified' }],
    ['no email', { email: null }, 409, EMAIL_REQUIRED],
    ['an unsupported email', { email: 'a..b@example.test' }, 422, EMAIL_UNSUPPORTED],
  ])('%s: no token, no slot, no send', async (_label, fields, status, body) => {
    const h = await harness({ users: [[1, fields]] });
    const res = await h.request();
    expect(res.status).toBe(status);
    expect(res.body).toEqual(body);
    expect(h.db.state.tokens.size).toBe(0);
    expect(h.db.state.requests).toHaveLength(0);
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.db.keys()).toEqual(['begin', 'lockTimeout', 'lockUserForIssue', 'rollback']);
  });

  it('a missing user row is 404', async () => {
    const h = await harness({ users: [] });
    const res = await h.request(7);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(h.db.keys()).toEqual(['begin', 'lockTimeout', 'lockUserForIssue', 'rollback']);
  });

  it.each([
    ['no session', {}, 401],
    ['no X-Expected-User-Id', { 'x-test-user': '1' }, 428],
    ['a mismatched X-Expected-User-Id', { 'x-test-user': '1', 'X-Expected-User-Id': '2' }, 412],
  ])('%s: %i before any SQL, limiter or send', async (_label, headers, status) => {
    const h = await harness();
    const res = await h.call({ method: 'POST', path: `${MOUNT}/request`, headers, json: {} });
    expect(res.status).toBe(status);
    if (status === 428) expect(res.body.code).toBe('ACCOUNT_REQUIRED');
    if (status === 412) expect(res.body.code).toBe('ACCOUNT_CHANGED');
    expect(h.db.log).toEqual([]);
    expect(h.ev.internals.requestLimiter.size()).toBe(0);
    expect(h.transport).not.toHaveBeenCalled();
  });

  it('a database error is 500 after rollback, logging only code and constraint', async () => {
    const h = await harness();
    h.db.failOn('countRequests', Object.assign(new Error(`${SENTINEL} detail`), { code: '57014' }));
    const res = await h.request();
    expect(res.status).toBe(500);
    expect(h.db.keys().at(-1)).toBe('rollback');
    expect(h.db.counters.checkedOut).toBe(0);
    expect(h.db.state.requests).toHaveLength(0);
    const output = consoleLines().join('\n');
    expect(output).toContain('(code=57014, constraint=unknown)');
    expect(output).not.toContain(SENTINEL);
  });
});

// ===========================================================================
describe('database rate limits (A-11, AC-11)', () => {
  it('exactly 60 seconds after the newest request is allowed', async () => {
    const h = await harness();
    h.db.addRequest(1, FAKE_EPOCH - 60_000);
    expect((await h.request()).status).toBe(202);
  });

  it.each([
    [59_999, '1'],
    [30_000, '30'],
    [1, '60'],
    [0, '60'],
  ])('%i ms after the newest is 429 with Retry-After %s', async (ago, retry) => {
    const h = await harness();
    h.db.addRequest(1, FAKE_EPOCH - ago);
    const before = h.db.state.requests.length;
    const res = await h.request();
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('TOO_MANY_REQUESTS');
    expect(res.headers['retry-after']).toBe(retry);
    // A 429 writes nothing.
    expect(h.db.state.requests).toHaveLength(before);
    expect(h.db.state.tokens.size).toBe(0);
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.db.keys().at(-1)).toBe('rollback');
  });

  it('the 6th request in an hour is 429, Retry-After from the oldest', async () => {
    const h = await harness();
    // Five requests, oldest 50 minutes ago, newest 2 minutes ago.
    for (const minutes of [50, 40, 30, 10, 2]) h.db.addRequest(1, FAKE_EPOCH - minutes * 60_000);
    const res = await h.request();
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe(String(10 * 60));
    expect(h.db.state.requests).toHaveLength(5);
  });

  it('a row exactly one hour old no longer counts and is deleted', async () => {
    const h = await harness();
    for (const minutes of [60, 40, 30, 10, 2]) h.db.addRequest(1, FAKE_EPOCH - minutes * 60_000);
    const res = await h.request();
    expect(res.status).toBe(202);
    expect(h.db.state.requests.map((r) => FAKE_EPOCH - r.requested_at.getTime())).toEqual([
      40 * 60_000,
      30 * 60_000,
      10 * 60_000,
      2 * 60_000,
      0,
    ]);
  });

  it('retryAfterFor takes the larger of both limits', () => {
    // Inputs as countRequests returns them: the SQL already compared the
    // timestamps and computed ceil(seconds); only clamping is left.
    expect(
      verification.retryAfterFor({
        count: 5,
        coolingDown: true,
        cooldownSeconds: 50,
        windowSeconds: 1,
      })
    ).toBe(50);
    expect(
      verification.retryAfterFor({
        count: 0,
        coolingDown: false,
        cooldownSeconds: null,
        windowSeconds: null,
      })
    ).toBe(0);
    // Clamped to 1..60 and 1..3600.
    expect(
      verification.retryAfterFor({
        count: 1,
        coolingDown: true,
        cooldownSeconds: 0,
        windowSeconds: 3600,
      })
    ).toBe(1);
    expect(
      verification.retryAfterFor({
        count: 5,
        coolingDown: false,
        cooldownSeconds: -5,
        windowSeconds: 9999,
      })
    ).toBe(3600);
    // Under the count limit and not cooling down: allowed, whatever the waits.
    expect(
      verification.retryAfterFor({
        count: 4,
        coolingDown: false,
        cooldownSeconds: 1,
        windowSeconds: 3000,
      })
    ).toBe(0);
  });

  // R2: decisions are made in database time to the microsecond. Times are
  // integer microseconds, as in timestamptz.
  const T_US = FAKE_EPOCH * 1000;
  const SECOND_US = 1_000_000;

  it.each([
    ['59.999200 s (the review reproduction)', 59_999_200, 429, '1'],
    ['59.999999 s', 59_999_999, 429, '1'],
    ['59.000001 s', 59_000_001, 429, '1'],
    ['0.000001 s', 1, 429, '60'],
    ['exactly 60.000000 s', 60 * SECOND_US, 202, undefined],
    ['60.000001 s', 60 * SECOND_US + 1, 202, undefined],
  ])('newest request %s old: %i', async (_label, agoUs, status, retry) => {
    const h = await harness();
    h.db.addRequestMicros(1, T_US - agoUs);
    const res = await h.request();
    expect(res.status).toBe(status);
    expect(res.headers['retry-after']).toBe(retry);
    if (status === 429) {
      expect(h.db.state.requests).toHaveLength(1);
      expect(h.db.state.tokens.size).toBe(0);
      expect(h.transport).not.toHaveBeenCalled();
      expect(h.db.keys().at(-1)).toBe('rollback');
    }
  });

  it('the same boundaries hold when t itself has sub-millisecond digits', async () => {
    const t = T_US + 123_456;
    const h = await harness();
    h.db.setNowMicros(t);
    h.db.addRequestMicros(1, t - (60 * SECOND_US - 1));
    expect((await h.request()).status).toBe(429);
    const h2 = await harness();
    h2.db.setNowMicros(t);
    h2.db.addRequestMicros(1, t - 60 * SECOND_US);
    expect((await h2.request()).status).toBe(202);
  });

  it('an hourly-window row 1 hour minus 1 microsecond old still counts', async () => {
    const h = await harness();
    h.db.addRequestMicros(1, T_US - (3600 * SECOND_US - 1));
    for (const minutes of [40, 30, 10, 2]) h.db.addRequest(1, FAKE_EPOCH - minutes * 60_000);
    const res = await h.request();
    expect(res.status).toBe(429);
    // ceil(0.000001 s) = 1.
    expect(res.headers['retry-after']).toBe('1');
    expect(h.db.state.requests).toHaveLength(5);
  });

  it('a row exactly 1 hour old (to the microsecond) is deleted and not counted', async () => {
    const t = T_US + 999;
    const h = await harness();
    h.db.setNowMicros(t);
    h.db.addRequestMicros(1, t - 3600 * SECOND_US);
    for (const minutes of [40, 30, 10, 2]) h.db.addRequest(1, FAKE_EPOCH - minutes * 60_000);
    expect((await h.request()).status).toBe(202);
    expect(h.db.state.requests).toHaveLength(5);
    expect(h.db.state.requests.some((r) => r.requested_at_us === t - 3600 * SECOND_US)).toBe(false);
  });

  it('t goes back to PostgreSQL as the exact clock text, never a Date', async () => {
    const t = T_US + 999;
    const h = await harness();
    h.db.setNowMicros(t);
    expect((await h.request()).status).toBe(202);
    const clock = clockText(t);
    expect(clock).toBe('2026-12-10T12:00:00.000999Z');
    for (const key of ['deleteOldRequests', 'countRequests', 'insertRequest']) {
      expect(h.db.log.find((e) => e.key === key).params[1]).toBe(clock);
    }
    expect(h.db.log.find((e) => e.key === 'upsertToken').params[3]).toBe(clock);
    // Stored to the microsecond: created_at = requested_at = t, and
    // expires_at = t + 30 minutes exactly.
    const row = h.db.state.tokens.get(1);
    expect(row.created_at_us).toBe(t);
    expect(row.expires_at_us - row.created_at_us).toBe(30 * 60 * SECOND_US);
    expect(h.db.state.requests[0].requested_at_us).toBe(t);
  });

  it('the limit and expiry SQL keeps t in PostgreSQL', () => {
    const { SQL } = verification;
    expect(SQL.clock).toBe(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`
    );
    expect(SQL.countRequests).toContain(
      "coalesce(max(requested_at) > $2::timestamptz - interval '60 seconds', false) AS cooling_down"
    );
    expect(SQL.countRequests).toContain(
      "ceil(extract(epoch FROM max(requested_at) + interval '60 seconds' - $2::timestamptz))::int"
    );
    expect(SQL.countRequests).toContain(
      "ceil(extract(epoch FROM min(requested_at) + interval '1 hour' - $2::timestamptz))::int"
    );
    expect(SQL.upsertToken).toContain("$4::timestamptz + interval '30 minutes'");
    expect(SQL.consumeToken).toContain('clock_timestamp() < expires_at AS live');
    // No JavaScript time arithmetic in the token module.
    const source = fs.readFileSync(path.join(SERVER_DIR, 'modules/email-verification.js'), 'utf8');
    const code = source.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '');
    expect(code).not.toMatch(/new Date|Date\.(now|parse)|getTime|toISOString/);
  });

  it('a Date passed back as t would fail the fake database (guards the guard)', async () => {
    const db = createFakeDb();
    await expect(
      db.pool.query(verification.SQL.countRequests, [1, new Date(FAKE_EPOCH)])
    ).rejects.toThrow(/exact clock text/);
  });

  it('limits come from the shared rows, not process memory', async () => {
    const h1 = await harness();
    await h1.request();
    // A second router (another process or instance) on the same data.
    const h2 = await harness();
    h2.db.state.requests.push(...h1.db.state.requests);
    const res = await h2.request();
    expect(res.status).toBe(429);
  });
});

// ===========================================================================
describe('compensating delete failure (A-29, AC-26)', () => {
  const authFailed = async () => ({
    ok: false,
    code: 'auth_failed',
    retryable: false,
    ambiguous: false,
    status: 401,
  });

  it.each([
    ['the DELETE', 'deleteIssuedToken'],
    ['the user lock', 'lockUserForCompensation'],
    ['the COMMIT', 'commit'],
  ])('a failure in %s keeps the response and the token', async (_label, key) => {
    const clean = await harness({ sendEmail: authFailed });
    const expected = await clean.request();

    const h = await harness({ sendEmail: authFailed });
    const original = h.db.pool.connect;
    let connects = 0;
    h.db.pool.connect = async () => {
      connects += 1;
      // Fail only inside the compensating transaction (the second client).
      if (connects === 2) h.db.failOn(key, Object.assign(new Error(SENTINEL), { code: '40P01' }));
      return original();
    };
    consoleSpies.forEach((spy) => spy.mockClear());
    const res = await h.request();
    expect(res.status).toBe(expected.status);
    expect(res.body).toEqual(expected.body);
    expect(h.db.state.tokens.size).toBe(1);
    expect(h.db.counters.checkedOut).toBe(0);
    expect(h.db.counters.openTransactions).toBe(0);
    expect([...consoleLines()].sort()).toEqual([
      '[email-verification] compensating delete failed (code=40P01, constraint=unknown)',
      '[email-verification] {"route":"request","outcome":"auth_failed"}',
    ]);
  });

  it('a failed connect for the compensation keeps the response', async () => {
    const h = await harness({ sendEmail: authFailed });
    const original = h.db.pool.connect;
    let connects = 0;
    h.db.pool.connect = async () => {
      connects += 1;
      if (connects === 2) throw Object.assign(new Error(SENTINEL), { code: '53300' });
      return original();
    };
    const res = await h.request();
    expect(res.status).toBe(502);
    expect(h.db.state.tokens.size).toBe(1);
    expect(consoleLines().join('\n')).not.toContain(SENTINEL);
  });
});

// ===========================================================================
describe('redemption (REQ-7, AC-5, AC-6, AC-9)', () => {
  const issue = async (h, userId = 1) => {
    const res = await h.request(userId);
    expect(res.status).toBe(202);
    return tokenFrom(h.transport, h.transport.mock.calls.length - 1);
  };

  it('a valid token verifies once', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.log.length = 0;
    const res = await h.confirm({ token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'verified' });
    expect(h.db.keys()).toEqual(REDEEM_KEYS);
    expect(h.db.state.users.get(1).email_verified_at).toEqual(new Date(FAKE_EPOCH));
    expect(h.db.state.tokens.size).toBe(0);

    const again = await h.confirm({ token });
    expect(again.status).toBe(400);
    expect(again.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.loginSpy).not.toHaveBeenCalled();
  });

  it('a token is live until just before expiry, then spent', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.advance(30 * 60 * 1000 - 1);
    expect((await h.confirm({ token })).status).toBe(200);

    const h2 = await harness();
    const expired = await issue(h2);
    h2.db.advance(30 * 60 * 1000);
    const res = await h2.confirm({ token: expired });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    // The expired token is deleted (the COMMIT keeps the deletion).
    expect(h2.db.state.tokens.size).toBe(0);
    expect(h2.db.state.users.get(1).email_verified_at).toBeNull();
    expect(h2.db.keys().slice(-2)).toEqual(['consumeToken', 'commit']);
  });

  const valid = randomCanonicalToken();
  it.each([
    ['a short token', { token: valid.slice(0, 42) }],
    ['a long token', { token: `${valid}A` }],
    ['a non-canonical last character', { token: `${valid.slice(0, 42)}B` }],
    ['invalid characters', { token: `${valid.slice(0, 41)}+/` }],
    ['padding', { token: `${valid}=` }],
    ['a number', { token: 12345 }],
    ['null', { token: null }],
    ['an array', { token: [valid] }],
    ['an object', { token: { value: valid } }],
    ['a missing token', {}],
    ['an oversized token', { token: 'A'.repeat(50_000) }],
    ['a top-level array', [valid]],
  ])('malformed input (%s): identical 400 and no SQL', async (_label, json) => {
    const h = await harness();
    const res = await h.confirm(json);
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.log).toEqual([]);
  });

  it.each([
    ['no body', undefined, undefined],
    ['text/plain', `{"token":"${valid}"}`, 'text/plain'],
    ['form-encoded', `token=${valid}`, 'application/x-www-form-urlencoded'],
    ['a JSON look-alike type', `{"token":"${valid}"}`, 'application/vnd.example+json'],
  ])('%s: identical 400 and no SQL', async (_label, body, type) => {
    const h = await harness();
    const headers = type ? { 'Content-Type': type } : {};
    const res = await h.call({ method: 'POST', path: `${MOUNT}/confirm`, headers, body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.log).toEqual([]);
  });

  it('an unknown token: 400 after the lookup only', async () => {
    const h = await harness();
    const res = await h.confirm({ token: randomCanonicalToken() });
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.keys()).toEqual(['findToken']);
  });

  it('a replacement leaves one row and the old token no longer redeems (AC-6)', async () => {
    const h = await harness();
    const first = await issue(h);
    h.db.advance(61_000);
    const second = await issue(h);
    expect(h.db.state.tokens.size).toBe(1);
    expect(h.db.state.tokens.get(1).token_hash.equals(sha256(second))).toBe(true);
    expect((await h.confirm({ token: first })).body).toEqual(INVALID_TOKEN_BODY);
    expect((await h.confirm({ token: second })).status).toBe(200);
  });

  it.each([
    ['changed', (db) => db.changeEmail(1, addressFor(9))],
    ['removed', (db) => db.changeEmail(1, null)],
    [
      'changed away and back',
      (db) => {
        db.changeEmail(1, addressFor(9));
        db.changeEmail(1, RECIPIENT);
      },
    ],
  ])('an email %s invalidates the token (AC-9)', async (_label, change) => {
    const h = await harness();
    const token = await issue(h);
    change(h.db);
    const res = await h.confirm({ token });
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.state.users.get(1).email_verified_at).toBeNull();
  });

  it('a token bound to another email is spent without verifying', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.state.users.get(1).email = addressFor(9); // without the trigger
    const res = await h.confirm({ token });
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.state.tokens.size).toBe(0);
    expect(h.db.state.users.get(1).email_verified_at).toBeNull();
  });

  it('a deleted account: 400', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.respondNext('lockUserForRedeem', { rows: [], rowCount: 0 });
    const res = await h.confirm({ token });
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.keys().slice(-2)).toEqual(['lockUserForRedeem', 'rollback']);
  });

  it('a token consumed while waiting for the lock: 400 and rollback', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.respondNext('consumeToken', { rows: [], rowCount: 0 });
    const res = await h.confirm({ token });
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.db.keys().slice(-2)).toEqual(['consumeToken', 'rollback']);
  });

  it('an UPDATE that matches no row rolls back and is 500', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.respondNext('markVerified', { rows: [], rowCount: 0 });
    const res = await h.confirm({ token });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'SERVER_ERROR', message: 'Something went wrong' });
    expect(h.db.state.tokens.size).toBe(1);
    expect(h.db.state.users.get(1).email_verified_at).toBeNull();
  });

  it('a failing UPDATE rolls back the token consumption', async () => {
    const h = await harness();
    const token = await issue(h);
    h.db.failOn('markVerified', Object.assign(new Error(SENTINEL), { code: '23514' }));
    const res = await h.confirm({ token });
    expect(res.status).toBe(500);
    expect(h.db.state.tokens.get(1).token_hash.equals(sha256(token))).toBe(true);
    expect(h.db.state.users.get(1).email_verified_at).toBeNull();
    expect(h.db.counters.checkedOut).toBe(0);
    expect(consoleLines().join('\n')).toContain('(code=23514, constraint=unknown)');
    // The token still works afterwards.
    expect((await h.confirm({ token })).status).toBe(200);
  });

  it('a lookup failure is 500', async () => {
    const h = await harness();
    h.db.failOn('findToken', Object.assign(new Error(SENTINEL), { code: '08006' }));
    const res = await h.confirm({ token: randomCanonicalToken() });
    expect(res.status).toBe(500);
  });

  it('verifies only the token owner, whoever is signed in', async () => {
    const h = await harness({
      users: [
        [1, { email: RECIPIENT }],
        [2, { email: addressFor(2) }],
      ],
    });
    const token = await issue(h, 1);
    const res = await h.confirm({ token }, { 'x-test-user': '2' });
    expect(res.status).toBe(200);
    expect(h.db.state.users.get(1).email_verified_at).not.toBeNull();
    expect(h.db.state.users.get(2).email_verified_at).toBeNull();
    expect(h.loginSpy).not.toHaveBeenCalled();
  });
});

// ===========================================================================
describe('methods and headers (REQ-8, AC-16)', () => {
  const paths = ['/request', '/confirm', '/request?token=abc', '/confirm?token=abc'];
  const methods = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  it.each(methods.flatMap((method) => paths.map((p) => [method, p])))(
    '%s %s is 405 with Allow: POST and touches nothing',
    async (method, p) => {
      const h = await harness();
      const res = await h.call({ method, path: `${MOUNT}${p}`, headers: { 'x-test-user': '1' } });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('POST');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(h.db.log).toEqual([]);
      expect(h.ev.internals.confirmLimiter.size()).toBe(0);
      expect(h.ev.internals.requestLimiter.size()).toBe(0);
      expect(h.transport).not.toHaveBeenCalled();
    }
  );

  it('every response carries no-store and no-referrer', async () => {
    const h = await harness({ transport: transportReturning(401) });
    await h.request();
    await h.request();
    await h.confirm({ token: 'bad' });
    await h.call({ method: 'POST', path: `${MOUNT}/request` });
    await h.call({
      method: 'POST',
      path: `${MOUNT}/confirm`,
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    for (const res of h.responses) {
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
  });

  it('responses never contain tokens, hashes, URLs or addresses', async () => {
    const h = await harness();
    await h.request();
    const token = tokenFrom(h.transport);
    await h.confirm({ token });
    await h.confirm({ token });
    const all = h.responses.map((r) => `${JSON.stringify(r.headers)}${r.text}`).join('\n');
    for (const secret of [
      token,
      sha256(token).toString('hex'),
      sha256(token).toString('base64'),
      sha256(token).toString('base64url'),
      'verify-email',
      RECIPIENT,
      'http',
    ]) {
      expect(all).not.toContain(secret);
    }
  });
});

// ===========================================================================
describe('feature flag (REQ-16, AC-21)', () => {
  const offValues = [undefined, '', 'TRUE', 'True', '1', 'true ', ' true', 'yes', 'false'];
  it.each(offValues.map((v) => [String(v), v]))(
    'EMAIL_VERIFICATION_ENABLED=%s: every request is 404 and touches nothing',
    async (_label, value) => {
      const h = await harness({ env: baseEnv({ EMAIL_VERIFICATION_ENABLED: value }) });
      const signedIn = { 'x-test-user': '1', 'X-Expected-User-Id': '1' };
      const cases = [
        { method: 'POST', path: `${MOUNT}/request`, headers: signedIn, json: {} },
        { method: 'POST', path: `${MOUNT}/confirm`, json: { token: randomCanonicalToken() } },
        { method: 'GET', path: `${MOUNT}/confirm?token=abc` },
        { method: 'HEAD', path: `${MOUNT}/request` },
        { method: 'DELETE', path: `${MOUNT}/confirm` },
        {
          method: 'POST',
          path: `${MOUNT}/confirm`,
          headers: { 'Content-Type': 'application/json' },
          body: `{"token": "${SENTINEL}"`,
        },
        {
          method: 'POST',
          path: `${MOUNT}/request`,
          headers: { 'Content-Type': 'application/json' },
          body: `{"x":"${'a'.repeat(120 * 1024)}"}`,
        },
      ];
      for (const options of cases) {
        const res = await h.call(options);
        expect(res.status).toBe(404);
        if (options.method !== 'HEAD') {
          expect(res.body).toEqual({ code: 'NOT_FOUND', message: 'Not found' });
        }
      }
      expect(h.db.log).toEqual([]);
      expect(h.sendSpy).not.toHaveBeenCalled();
      expect(h.transport).not.toHaveBeenCalled();
      expect(sweepSpy).not.toHaveBeenCalled();
      expect(h.ev.internals.sweepState.started).toBe(0);
      expect(h.ev.internals.confirmLimiter.size()).toBe(0);
      expect(h.ev.internals.requestLimiter.size()).toBe(0);
      expect(consoleLines().join('\n')).not.toContain(SENTINEL);
    }
  );

  it('is read on every request', async () => {
    const env = baseEnv({ EMAIL_VERIFICATION_ENABLED: undefined });
    const h = await harness({ env });
    expect((await h.confirm({ token: 'x' })).status).toBe(404);
    env.EMAIL_VERIFICATION_ENABLED = 'true';
    expect((await h.confirm({ token: 'x' })).status).toBe(400);
    env.EMAIL_VERIFICATION_ENABLED = 'false';
    expect((await h.confirm({ token: 'x' })).status).toBe(404);
  });

  it('the router repeats the check without the gate', async () => {
    const env = baseEnv({ EMAIL_VERIFICATION_ENABLED: undefined });
    const db = createFakeDb();
    const ev = createEmailVerificationRouter({ pool: db.pool, env });
    const app = express();
    app.use(express.json());
    app.use(MOUNT, ev.router);
    const server = await listen(app);
    openServers.push(server);
    const res = await send(server.port, {
      method: 'POST',
      path: `${MOUNT}/confirm`,
      json: { token: randomCanonicalToken() },
    });
    expect(res.status).toBe(404);
    expect(db.log).toEqual([]);
    expect(ev.internals.confirmLimiter.size()).toBe(0);
  });
});

// ===========================================================================
describe('body-parser errors (A-25)', () => {
  it('malformed JSON on /confirm is 400 INVALID_TOKEN and uses one IP attempt', async () => {
    const h = await harness();
    const res = await h.call({
      method: 'POST',
      path: `${MOUNT}/confirm`,
      headers: { 'Content-Type': 'application/json' },
      body: `{"token":"${SENTINEL}`,
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.ev.internals.confirmLimiter.size()).toBe(1);
    expect(consoleLines().join('\n')).not.toMatch(new RegExp(`${SENTINEL}|Unexpected|SyntaxError`));
  });

  it('malformed JSON on /request is 400 INVALID_REQUEST', async () => {
    const h = await harness();
    const res = await h.call({
      method: 'POST',
      path: `${MOUNT}/request`,
      headers: { 'Content-Type': 'application/json', 'x-test-user': '1' },
      body: '{bad',
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_REQUEST', message: 'The request could not be read' });
    expect(h.db.log).toEqual([]);
  });
});

describe('bodyErrorHandler error filtering (A-25)', () => {
  const fakeRes = () => {
    const res = {
      statusCode: 200,
      headers: {},
      body: undefined,
      set(name, value) {
        this.headers[name.toLowerCase()] = value;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.body = value;
        return this;
      },
    };
    return res;
  };
  const build = (env) =>
    createEmailVerificationRouter({ pool: createFakeDb().pool, sendEmail: vi.fn(), env });

  it('passes an error without a body-parser type to next unchanged', () => {
    const ev = build(baseEnv());
    for (const err of [new Error('other'), { type: 'not.a.parser.type' }, null, 'x']) {
      const next = vi.fn();
      const res = fakeRes();
      ev.bodyErrorHandler(err, { method: 'POST', path: '/confirm', ip: '127.0.0.1' }, res, next);
      expect(next).toHaveBeenCalledWith(err);
      expect(res.body).toBeUndefined();
    }
    expect(ev.internals.confirmLimiter.size()).toBe(0);
  });

  it.each([
    'entity.parse.failed',
    'entity.too.large',
    'charset.unsupported',
    'encoding.unsupported',
    'parameters.too.many',
    'request.aborted',
    'request.size.invalid',
    'stream.encoding.set',
  ])('handles %s on /confirm with one IP attempt', (type) => {
    const ev = build(baseEnv());
    const next = vi.fn();
    const res = fakeRes();
    const err = Object.assign(new Error(SENTINEL), { type, body: SENTINEL });
    ev.bodyErrorHandler(err, { method: 'POST', path: '/confirm', ip: '127.0.0.1' }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(ev.internals.confirmLimiter.size()).toBe(1);
    expect(consoleLines().join('\n')).not.toContain(SENTINEL);
  });

  it('with the flag off answers 404 for any error, with no limiter use', () => {
    const ev = build(baseEnv({ EMAIL_VERIFICATION_ENABLED: 'false' }));
    for (const err of [new Error('other'), { type: 'entity.parse.failed' }]) {
      const next = vi.fn();
      const res = fakeRes();
      ev.bodyErrorHandler(err, { method: 'POST', path: '/confirm', ip: '127.0.0.1' }, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    }
    expect(ev.internals.confirmLimiter.size()).toBe(0);
  });
});

// ===========================================================================
describe('logging (REQ-13, AC-14)', () => {
  it('writes one outcome line per request and never secrets', async () => {
    const h = await harness();
    await h.request(1, { json: { note: SENTINEL } });
    const token = tokenFrom(h.transport);
    const message = sentMessage(h.transport);
    const idempotencyKey = h.sendSpy.mock.calls[0][0].idempotencyKey;
    await h.confirm({ token });
    await h.confirm({ token, extra: SENTINEL });
    await h.confirm({ token: SENTINEL });
    await h.call({
      method: 'POST',
      path: `${MOUNT}/confirm`,
      headers: { 'Content-Type': 'application/json' },
      body: `{"token":"${SENTINEL}"`,
    });

    const lines = outcomeLines();
    expect(lines).toEqual([
      '[email-verification] {"route":"request","outcome":"accepted"}',
      '[email-verification] {"route":"confirm","outcome":"verified"}',
      '[email-verification] {"route":"confirm","outcome":"invalid_token"}',
      '[email-verification] {"route":"confirm","outcome":"invalid_token"}',
      '[email-verification] {"route":"confirm","outcome":"body_rejected"}',
    ]);

    const output = consoleLines().join('\n');
    const hash = sha256(token);
    for (const secret of [
      token,
      hash.toString('hex'),
      hash.toString('base64'),
      hash.toString('base64url'),
      'verify-email',
      APP_ORIGIN,
      RECIPIENT,
      message.subject,
      'expires in',
      idempotencyKey,
      'msg_synthetic_1',
      SENTINEL,
      '    at ',
    ]) {
      expect(output).not.toContain(secret);
    }
  });
});

// ===========================================================================
describe('bounded single-flight sweep (REQ-21, AC-27, AC-31)', () => {
  it('starts only after the response is written', async () => {
    const h = await harness();
    sweepSpy.mockImplementation(async () => {
      h.events.push('sweep');
    });
    await h.request();
    await waitFor(() => h.events.includes('sweep'), 'sweep');
    expect(h.events).toEqual(['finish', 'sweep']);
  });

  it('runs the bounded statements in their own transaction', async () => {
    const h = await harness();
    sweepSpy.mockImplementation(realSweep);
    await h.request();
    await waitFor(() => h.db.keys().includes('sweepTokens') && !h.ev.internals.sweepState.running);
    expect(h.db.keys().slice(ISSUE_KEYS.length)).toEqual([
      'begin',
      'sweepStatementTimeout',
      'sweepLockTimeout',
      'sweepRequests',
      'sweepTokens',
      'commit',
    ]);
    expect(verification.SQL.sweepStatementTimeout).toBe("SET LOCAL statement_timeout = '2s'");
    expect(verification.SQL.sweepLockTimeout).toBe("SET LOCAL lock_timeout = '500ms'");
    for (const key of ['sweepRequests', 'sweepTokens']) {
      expect(verification.SQL[key]).toContain('LIMIT 100');
      expect(verification.SQL[key]).toContain('FOR UPDATE SKIP LOCKED');
    }
    expect(verification.SQL.sweepRequests).toContain("requested_at < now() - interval '2 hours'");
    expect(verification.SQL.sweepTokens).toContain('expires_at < now()');
  });

  it('deletes at most 100 rows per table and nothing still in use', async () => {
    const db = createFakeDb();
    for (let id = 1; id <= 150; id += 1) {
      db.addUser(id, { email: addressFor(id) });
      db.addRequest(id, FAKE_EPOCH - 3 * 60 * 60 * 1000);
      db.state.tokens.set(id, {
        user_id: id,
        token_hash: sha256(randomCanonicalToken()),
        email: addressFor(id),
        created_at: new Date(FAKE_EPOCH - 60 * 60 * 1000),
        expires_at: new Date(FAKE_EPOCH - 30 * 60 * 1000),
      });
    }
    db.addUser(500, { email: addressFor(50) });
    db.addRequest(500, FAKE_EPOCH - 90 * 60 * 1000); // under two hours
    db.state.tokens.set(500, {
      user_id: 500,
      token_hash: sha256(randomCanonicalToken()),
      email: addressFor(50),
      created_at: new Date(FAKE_EPOCH),
      expires_at: new Date(FAKE_EPOCH + 60_000),
    });
    await realSweep(db.pool);
    expect(db.state.requests).toHaveLength(51);
    expect(db.state.tokens.size).toBe(51);
    expect(db.state.requests.some((r) => r.user_id === 500)).toBe(true);
    expect(db.state.tokens.has(500)).toBe(true);
    expect(db.counters.checkedOut).toBe(0);
  });

  it('50 successful responses with a stuck sweep start exactly one sweep', async () => {
    const users = Array.from({ length: 52 }, (_, i) => [i + 1, { email: addressFor(i + 1) }]);
    const h = await harness({ users, trustProxy: true, env: baseEnv({ EMAIL_DELIVERY: 'log' }) });
    sweepSpy.mockImplementation(realSweep);
    const stuck = h.db.holdNext('sweepStatementTimeout');
    for (let id = 1; id <= 50; id += 1) {
      const res = await h.request(id, { headers: { 'X-Forwarded-For': `198.51.100.${id}` } });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'logged', expiresInMinutes: 30 });
    }
    await waitFor(() => h.ev.internals.sweepState.started === 1, 'first sweep');
    expect(h.ev.internals.sweepState.started).toBe(1);
    expect(sweepSpy).toHaveBeenCalledTimes(1);
    expect(h.db.keys().filter((k) => k === 'sweepStatementTimeout')).toHaveLength(1);
    expect(h.db.counters.checkedOut).toBe(1); // only the stuck sweep

    stuck.resolve();
    await waitFor(() => !h.ev.internals.sweepState.running, 'sweep to settle');
    expect(h.db.counters.checkedOut).toBe(0);
    await h.request(51, { headers: { 'X-Forwarded-For': '198.51.100.51' } });
    await waitFor(() => h.ev.internals.sweepState.started === 2, 'second sweep');
  });

  it('a rejected sweep is logged by code only and the next response starts a new one', async () => {
    const h = await harness({
      users: [
        [1, { email: RECIPIENT }],
        [2, { email: addressFor(2) }],
      ],
    });
    sweepSpy.mockImplementation(realSweep);
    const stuck = h.db.holdNext('sweepRequests');
    expect((await h.request(1)).status).toBe(202);
    await waitFor(() => h.ev.internals.sweepState.running, 'sweep start');
    stuck.reject(Object.assign(new Error(SENTINEL), { code: '57014' }));
    await waitFor(() => !h.ev.internals.sweepState.running, 'sweep to settle');
    expect(consoleLines().join('\n')).toContain(
      '[email-verification] sweep failed (code=57014, constraint=unknown)'
    );
    expect(consoleLines().join('\n')).not.toContain(SENTINEL);
    expect(h.db.counters.checkedOut).toBe(0);
    expect((await h.request(2)).status).toBe(202);
    await waitFor(() => h.ev.internals.sweepState.started === 2, 'second sweep');
  });

  it('a sweep that throws synchronously or never settles changes no response', async () => {
    const h = await harness({
      users: [
        [1, { email: RECIPIENT }],
        [2, { email: addressFor(2) }],
      ],
    });
    sweepSpy.mockImplementation(() => {
      throw new Error(SENTINEL);
    });
    const first = await h.request(1);
    expect(first.body).toEqual({ status: 'accepted', expiresInMinutes: 30 });
    await waitFor(() => !h.ev.internals.sweepState.running);
    sweepSpy.mockImplementation(() => new Promise(() => {}));
    const second = await h.request(2);
    expect(second.body).toEqual({ status: 'accepted', expiresInMinutes: 30 });
    expect(consoleLines().join('\n')).not.toContain(SENTINEL);
  });
});

// ===========================================================================
describe('verification template (REQ-12, AC-15)', () => {
  const token = randomCanonicalToken();
  const url = `${APP_ORIGIN}/verify-email#token=${token}`;

  it('renders the subject, link, expiry and ignore instruction', () => {
    const out = template.render({ verificationUrl: url, expiresInMinutes: 30 });
    expect(out.subject).toBe('Verify your WanderWise email address');
    for (const part of [out.text, out.html]) {
      expect(part).toContain('30 minutes');
      expect(part).toContain('If you did not request this, you can ignore this email.');
    }
    expect(out.text.split('\n')).toContain(url);
    expect(out.html).toContain(`<a href="${url}"`);
    expect(out.html).not.toMatch(/<img|utm_|track|pixel/i);
    expect(out.text).not.toMatch(/utm_|track/i);
    // The only URL in either part is the verification URL.
    const urls = `${out.text}\n${out.html}`.match(/https?:\/\/[^\s"<]+/g);
    expect(new Set(urls)).toEqual(new Set([url]));
  });

  it('escapes HTML-special characters in the URL', () => {
    const hostile = `${APP_ORIGIN}/verify-email#token=a&b<c>"d'e`;
    const out = template.render({ verificationUrl: hostile, expiresInMinutes: 30 });
    const escaped = 'href="http://localhost:5173/verify-email#token=a&amp;b&lt;c&gt;&quot;d&#39;e"';
    expect(out.html).toContain(escaped);
    expect(out.html).not.toContain('<c>');
    expect(out.text.split('\n')).toContain(hostile);
  });

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['ftp', 'ftp://example.test/x'],
    ['a space', 'http://a.example.test/x y'],
    ['a line break', 'http://a.example.test/\nx'],
    ['relative', '/verify-email#token=x'],
    ['not a string', 42],
  ])('refuses a %s URL', (_label, verificationUrl) => {
    expect(() => template.render({ verificationUrl, expiresInMinutes: 30 })).toThrow(TypeError);
  });

  it('refuses a non-positive or fractional expiry', () => {
    for (const expiresInMinutes of [0, -1, 1.5, '30', undefined]) {
      expect(() => template.render({ verificationUrl: url, expiresInMinutes })).toThrow(TypeError);
    }
  });

  it('the rendered email passes the service validation', async () => {
    const out = template.render({ verificationUrl: url, expiresInMinutes: 30 });
    const transport = transportReturning(200);
    const result = await realSendEmail({ to: RECIPIENT, ...out }, { transport, env: baseEnv() });
    expect(result.ok).toBe(true);
  });
});

// ===========================================================================
describe('synthetic database preflight script (A-27, AC-29)', () => {
  const OK_URL = 'postgresql://synthetic_user@127.0.0.1:5432/ww_synth_unit?sslmode=disable';
  const check = (env, exists = () => false) =>
    verifyScript.validateEnvironment({ env, cwd: '/nonexistent/synthetic-cwd', exists });

  it('accepts a loopback ww_synth_ URL with exactly sslmode=disable', () => {
    expect(check({ DATABASE_URL: OK_URL })).toEqual({
      ok: true,
      config: {
        host: '127.0.0.1',
        port: 5432,
        user: 'synthetic_user',
        password: undefined,
        database: 'ww_synth_unit',
      },
    });
    expect(check({ DATABASE_URL: OK_URL.replace('127.0.0.1', 'localhost') }).ok).toBe(true);
    expect(check({ DATABASE_URL: OK_URL.replace('127.0.0.1', '[::1]') }).ok).toBe(true);
  });

  it('rejects a .env file in the working directory', () => {
    const seen = [];
    const result = check({ DATABASE_URL: OK_URL }, (file) => {
      seen.push(file);
      return true;
    });
    expect(result).toEqual({ ok: false, reason: 'dotenv_file_present' });
    expect(seen).toEqual([path.join('/nonexistent/synthetic-cwd', '.env')]);
  });

  const PG_VARIABLES = [...PG_OVERRIDE_VARS, 'PGPORT', 'PGUSER'];
  it.each(PG_VARIABLES)('rejects %s', (name) => {
    expect(check({ DATABASE_URL: OK_URL, [name]: 'x' })).toEqual({
      ok: false,
      reason: 'pg_override_set',
    });
  });

  it.each([
    ['missing', undefined, 'database_url_missing'],
    ['another scheme', OK_URL.replace('postgresql:', 'postgres:'), 'scheme_not_postgresql'],
    ['a remote host', OK_URL.replace('127.0.0.1', 'db.example.test'), 'host_not_loopback'],
    ['a private host', OK_URL.replace('127.0.0.1', '10.0.0.5'), 'host_not_loopback'],
    ['a wrong database', OK_URL.replace('ww_synth_unit', 'wanderwise'), 'database_not_synthetic'],
    ['an uppercase database', OK_URL.replace('_unit', '_Unit'), 'database_not_synthetic'],
    ['no query', OK_URL.replace('?sslmode=disable', ''), 'query_not_sslmode_disable'],
    ['sslmode=require', OK_URL.replace('disable', 'require'), 'query_not_sslmode_disable'],
    ['an extra parameter', `${OK_URL}&host=db.example.test`, 'query_not_sslmode_disable'],
    ['a fragment', `${OK_URL}#x`, 'fragment_not_allowed'],
  ])('rejects %s', (_label, url, reason) => {
    expect(check({ DATABASE_URL: url })).toEqual({ ok: false, reason });
  });

  it('connects through server/modules/pool.js only after validation', () => {
    const source = fs.readFileSync(path.join(REPO_DIR, 'scripts/verify-synthetic-db.js'), 'utf8');
    expect(source).toContain("'../server/modules/pool.js'");
    expect(source).not.toMatch(/require\(['"]dotenv['"]\)/);
    expect(source).not.toMatch(/new (Client|Pool)\(/);
  });

  it('refuses the default connection when env is not process.env', async () => {
    const lines = [];
    const code = await verifyScript.run({
      env: { DATABASE_URL: OK_URL },
      cwd: '/nonexistent/synthetic-cwd',
      write: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('env_not_process_env');
    expect(realPoolCalls).toEqual({ query: 0, connect: 0 });
  });

  it('sslmode=disable overrides the ssl option pool.js forces (pg 8.23.0)', () => {
    const ConnectionParameters = require('pg/lib/connection-parameters');
    const forced = { rejectUnauthorized: false };
    expect(new ConnectionParameters({ connectionString: OK_URL, ssl: forced }).ssl).toBe(false);
    expect(
      new ConnectionParameters({
        connectionString: OK_URL.replace('?sslmode=disable', ''),
        ssl: forced,
      }).ssl
    ).toEqual(forced);
  });

  it('issues only SELECT statements', () => {
    const writes = /;|\b(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE|COPY|SET)\b/i;
    for (const text of Object.values(verifyScript.CHECK_QUERIES)) {
      expect(text.trim()).toMatch(/^SELECT\s/);
      expect(text).not.toMatch(writes);
    }
  });

  const fakeClient = (identity, schema) => {
    const queries = [];
    return {
      queries,
      client: {
        query: async (text) => {
          queries.push(text);
          return { rows: [text === verifyScript.CHECK_QUERIES.identity ? identity : schema] };
        },
        end: async () => {},
      },
    };
  };
  const GOOD_SCHEMA = {
    has_user: true,
    has_verified_column: true,
    has_004_trigger: true,
    has_tokens: true,
    has_requests: true,
    has_005_trigger: true,
  };

  it('passes a correct synthetic database with SELECTs only and prints no identity', async () => {
    const { client, queries } = fakeClient(
      { database: 'ww_synth_unit', server_addr: '127.0.0.1', marker: verifyScript.MARKER },
      GOOD_SCHEMA
    );
    const lines = [];
    const code = await verifyScript.run({
      env: { DATABASE_URL: OK_URL },
      cwd: '/nonexistent/synthetic-cwd',
      write: (line) => lines.push(line),
      connect: async () => client,
    });
    expect(code).toBe(0);
    expect(queries).toContain(verifyScript.CHECK_QUERIES.ssl);
    expect(queries.every((q) => q.trim().startsWith('SELECT'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/ww_synth_unit|synthetic_user|127\.0\.0\.1|postgresql/);
  });

  const IDENTITY = {
    database: 'ww_synth_unit',
    server_addr: null,
    marker: 'wanderwise-synthetic-disposable',
  };
  it.each([
    ['a different database', { ...IDENTITY, database: 'ww_synth_other' }, GOOD_SCHEMA],
    ['a remote server', { ...IDENTITY, server_addr: '10.1.2.3' }, GOOD_SCHEMA],
    ['no marker', { ...IDENTITY, marker: null }, GOOD_SCHEMA],
    ['a wrong marker', { ...IDENTITY, marker: 'production' }, GOOD_SCHEMA],
    ['005 missing', IDENTITY, { ...GOOD_SCHEMA, has_tokens: false }],
  ])('fails for %s', async (_label, identity, schema) => {
    const { client } = fakeClient(identity, schema);
    const code = await verifyScript.run({
      env: { DATABASE_URL: OK_URL },
      cwd: '/nonexistent/synthetic-cwd',
      write: () => {},
      connect: async () => client,
    });
    expect(code).toBe(1);
  });

  it('never connects when validation fails', async () => {
    const connect = vi.fn();
    const code = await verifyScript.run({
      env: { DATABASE_URL: OK_URL, PGHOST: 'db.example.test' },
      cwd: '/nonexistent/synthetic-cwd',
      write: () => {},
      connect,
    });
    expect(code).toBe(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it('accepts loopback and socket server addresses only', () => {
    for (const ok of [null, '127.0.0.1', '127.1.2.3', '::1']) {
      expect(verifyScript.isLoopbackServerAddress(ok)).toBe(true);
    }
    for (const bad of ['10.0.0.1', '::ffff:10.0.0.1', '2001:db8::1', 5]) {
      expect(verifyScript.isLoopbackServerAddress(bad)).toBe(false);
    }
  });
});

// ===========================================================================
describe('PG test guard (REQ-18, AC-28)', () => {
  const OK = 'postgresql://synthetic_user@127.0.0.1:5432/ww_synth_unit';

  it.each([
    ['127.0.0.1', OK, '127.0.0.1'],
    ['localhost', OK.replace('127.0.0.1', 'localhost'), 'localhost'],
    ['[::1]', OK.replace('127.0.0.1', '[::1]'), '::1'],
  ])('accepts %s', (_label, url, host) => {
    const result = validateSyntheticUrl(url, {});
    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({ host, port: 5432, database: 'ww_synth_unit' });
    expect(result.config).not.toHaveProperty('connectionString');
  });

  it.each([
    ['any query string', `${OK}?sslmode=disable`, 'query_not_allowed'],
    ['an empty query', `${OK}?`, 'query_not_allowed'],
    ['a fragment', `${OK}#x`, 'fragment_not_allowed'],
    ['a remote host', OK.replace('127.0.0.1', 'db.example.test'), 'host_not_loopback'],
    ['a private address', OK.replace('127.0.0.1', '192.168.1.10'), 'host_not_loopback'],
    ['a non-synthetic database', OK.replace('ww_synth_unit', 'ww'), 'database_not_synthetic'],
    ['a prefix-only database', OK.replace('ww_synth_unit', 'ww_synth_'), 'database_not_synthetic'],
    ['a postgres: scheme', OK.replace('postgresql:', 'postgres:'), 'scheme_not_postgresql'],
    ['an http: scheme', OK.replace('postgresql:', 'http:'), 'scheme_not_postgresql'],
    ['not a string', 42, 'url_missing'],
  ])('rejects %s without connecting', (_label, url, reason) => {
    expect(validateSyntheticUrl(url, {})).toEqual({ ok: false, reason });
  });

  it.each(PG_OVERRIDE_VARS)('rejects a set %s', (name) => {
    const result = validateSyntheticUrl(OK, { [name]: '' });
    expect(result).toEqual({ ok: false, reason: 'pg_override_set' });
  });

  it('skips when not required and fails at load when required', () => {
    expect(loadSyntheticPgConfig({})).toEqual({ enabled: false, reason: 'url_missing' });
    expect(loadSyntheticPgConfig({ WW_PG_TEST_DATABASE_URL: `${OK}?x=1` }).enabled).toBe(false);
    // A valid URL alone does not run the scenarios: only WW_PG_TESTS=required does.
    expect(loadSyntheticPgConfig({ WW_PG_TEST_DATABASE_URL: OK })).toEqual({
      enabled: false,
      reason: 'not_required',
    });
    expect(loadSyntheticPgConfig({ WW_PG_TESTS: 'yes', WW_PG_TEST_DATABASE_URL: OK }).enabled).toBe(
      false
    );
    expect(() => loadSyntheticPgConfig({ WW_PG_TESTS: 'required' })).toThrow(/required/);
    expect(() =>
      loadSyntheticPgConfig({ WW_PG_TESTS: 'required', WW_PG_TEST_DATABASE_URL: `${OK}?x=1` })
    ).toThrow(/query_not_allowed/);
    expect(
      loadSyntheticPgConfig({ WW_PG_TESTS: 'required', WW_PG_TEST_DATABASE_URL: OK }).enabled
    ).toBe(true);
  });

  it('never reads DATABASE_URL', () => {
    const read = [];
    const env = new Proxy(
      { DATABASE_URL: OK, WW_PG_TEST_DATABASE_URL: OK },
      {
        get(target, key) {
          read.push(key);
          return target[key];
        },
      }
    );
    loadSyntheticPgConfig(env);
    expect(read).toContain('WW_PG_TEST_DATABASE_URL');
    expect(read).not.toContain('DATABASE_URL');
  });

  it('accepts loopback and socket server addresses only', () => {
    expect(pgLoopback(null)).toBe(true);
    expect(pgLoopback('127.0.0.1')).toBe(true);
    expect(pgLoopback('::1')).toBe(true);
    expect(pgLoopback('10.0.0.1')).toBe(false);
  });
});

// ===========================================================================
describe('router without the gate, and errorHandler scope (R3, R4)', () => {
  it('mounted alone, the router counts each /confirm once and validates before SQL', async () => {
    const db = createFakeDb();
    const ev = createEmailVerificationRouter({ pool: db.pool, sendEmail: vi.fn(), env: baseEnv() });
    const app = express();
    app.use(express.json());
    app.use(MOUNT, ev.router);
    const server = await listen(app);
    openServers.push(server);
    const bad = await send(server.port, {
      method: 'POST',
      path: `${MOUNT}/confirm`,
      json: { token: 'short' },
    });
    expect(bad.status).toBe(400);
    expect(db.log).toEqual([]);
    const unknown = await send(server.port, {
      method: 'POST',
      path: `${MOUNT}/confirm`,
      json: { token: randomCanonicalToken() },
    });
    expect(unknown.status).toBe(400);
    expect(db.keys()).toEqual(['findToken']);
    // Two requests, two attempts: 28 left of 30.
    for (let i = 0; i < 28; i += 1) {
      await send(server.port, { method: 'POST', path: `${MOUNT}/confirm`, json: {} });
    }
    const blocked = await send(server.port, {
      method: 'POST',
      path: `${MOUNT}/confirm`,
      json: {},
    });
    expect(blocked.status).toBe(429);
  });

  it('errorHandler passes on other sub-paths and responses already started', () => {
    const ev = createEmailVerificationRouter({
      pool: createFakeDb().pool,
      sendEmail: vi.fn(),
      env: baseEnv(),
    });
    const err = new Error('synthetic');
    const next = vi.fn();
    const res = { headersSent: false, set: vi.fn(), status: vi.fn(), json: vi.fn() };
    ev.errorHandler(err, { path: '/other' }, res, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(res.set).not.toHaveBeenCalled();
    const started = { ...res, headersSent: true };
    ev.errorHandler(err, { path: '/confirm' }, started, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(started.status).not.toHaveBeenCalled();
  });

  it('errorHandler answers 404 when the flag is off', () => {
    const ev = createEmailVerificationRouter({
      pool: createFakeDb().pool,
      sendEmail: vi.fn(),
      env: baseEnv({ EMAIL_VERIFICATION_ENABLED: 'false' }),
    });
    const res = {
      headersSent: false,
      headers: {},
      set(name, value) {
        this.headers[name.toLowerCase()] = value;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.body = value;
        return this;
      },
    };
    const next = vi.fn();
    ev.errorHandler(new Error('synthetic'), { path: '/request' }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  });
});

describe('installed body-parser error types (R4, A-25)', () => {
  it('bodyErrorHandler recognizes every err.type the installed parsers set', () => {
    const files = [
      ...fs
        .readdirSync(path.join(REPO_DIR, 'node_modules/body-parser/lib/types'))
        .map((f) => path.join(REPO_DIR, 'node_modules/body-parser/lib/types', f)),
      path.join(REPO_DIR, 'node_modules/body-parser/lib/read.js'),
      path.join(REPO_DIR, 'node_modules/raw-body/index.js'),
    ];
    const types = new Set();
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/type: (?:err\.type \|\| )?'([a-z.A-Z]+)'/g)) {
        types.add(match[1]);
      }
    }
    expect(types.size).toBeGreaterThanOrEqual(11);
    const fakeRes = () => ({
      statusCode: 0,
      headers: {},
      set(name, value) {
        this.headers[name.toLowerCase()] = value;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.body = value;
        return this;
      },
    });
    for (const type of types) {
      const ev = createEmailVerificationRouter({
        pool: createFakeDb().pool,
        sendEmail: vi.fn(),
        env: baseEnv(),
      });
      const res = fakeRes();
      const next = vi.fn();
      ev.bodyErrorHandler(
        Object.assign(new Error('synthetic'), { type }),
        { path: '/confirm', method: 'POST', ip: '127.0.0.1' },
        res,
        next
      );
      expect(next, type).not.toHaveBeenCalled();
      expect(res.statusCode, type).toBe(400);
      expect(res.body, type).toEqual(INVALID_TOKEN_BODY);
      expect(ev.internals.confirmLimiter.size(), type).toBe(1);
    }
  });
});

// D2.3 same-origin assumption: the verification endpoints answer OPTIONS
// with 404/405 and no CORS headers, which only works while browsers call
// them same-origin. Guard the two things that keep it so.
describe('same-origin request flow (D2.3)', () => {
  it('the Vite dev server proxies /api to the backend on port 8080', () => {
    const config = fs.readFileSync(path.join(REPO_DIR, 'vite.config.mjs'), 'utf8');
    expect(config).toMatch(/proxy:\s*\{\s*'\/api':\s*'http:\/\/localhost:8080',?\s*\}/);
  });

  it('no frontend source calls the API through an absolute URL or a base URL', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(m?jsx?|tsx?)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (/https?:\/\/[^'"`\s]*\/api\//.test(text) || /\bbaseURL\b/.test(text)) {
            offenders.push(path.relative(REPO_DIR, full));
          }
        }
      }
    };
    walk(path.join(REPO_DIR, 'src'));
    expect(offenders).toEqual([]);
  });
});

describe('reference schema (R5, REQ-3)', () => {
  const schema = fs.readFileSync(path.join(REPO_DIR, 'database.sql'), 'utf8');
  const migration = fs.readFileSync(
    path.join(REPO_DIR, 'migrations/005_email_verification.sql'),
    'utf8'
  );
  // Statements with whitespace collapsed. Semicolons inside $$ bodies do not
  // split, so function bodies are compared too.
  const statementsOf = (sql) =>
    sql
      .replace(/--.*$/gm, '')
      .replace(/\$\$[\s\S]*?\$\$/g, (body) => body.replace(/;/g, '\uE000'))
      .split(';')
      .map((statement) =>
        statement
          .replace(/\uE000/g, ';')
          .replace(/\s+/g, ' ')
          .trim()
      )
      .filter(Boolean);

  it('declares every sequence before a nextval() uses it', () => {
    const declared = new Set();
    for (const statement of statementsOf(schema)) {
      const created = statement.match(/^CREATE SEQUENCE (?:IF NOT EXISTS )?([a-z_]+)/i);
      if (created) declared.add(created[1]);
      for (const use of statement.matchAll(/nextval\('([a-z_]+)'/gi)) {
        expect(declared.has(use[1]), `${use[1]} used before it is declared`).toBe(true);
      }
    }
  });

  const tablesIn = (sql) =>
    new Set(
      statementsOf(sql)
        .map((st) => st.match(/^CREATE TABLE (?:IF NOT EXISTS )?"?([a-z_]+)"?/i))
        .filter(Boolean)
        .map((match) => match[1])
    );

  it('creates every table it defines before any reference to it', () => {
    const defined = tablesIn(schema);
    const created = new Set();
    for (const statement of statementsOf(schema)) {
      const table = statement.match(/^CREATE TABLE (?:IF NOT EXISTS )?"?([a-z_]+)"?/i);
      const own = table ? table[1] : null;
      for (const ref of statement.matchAll(/REFERENCES "?([a-z_]+)"?\s*\(/gi)) {
        if (ref[1] === own || !defined.has(ref[1])) continue;
        expect(created.has(ref[1]), `${own ?? statement.slice(0, 40)} references ${ref[1]}`).toBe(
          true
        );
      }
      if (own) created.add(own);
    }
  });

  it('references no table it does not define', () => {
    const defined = tablesIn(schema);
    const missing = new Set();
    for (const statement of statementsOf(schema)) {
      for (const ref of statement.matchAll(/REFERENCES "?([a-z_]+)"?\s*\(/gi)) {
        if (!defined.has(ref[1])) missing.add(ref[1]);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it('uses no sequence it does not declare (explicitly or through serial)', () => {
    const declared = new Set();
    for (const statement of statementsOf(schema)) {
      const created = statement.match(/^CREATE SEQUENCE (?:IF NOT EXISTS )?([a-z_]+)/i);
      if (created) declared.add(created[1]);
      const table = statement.match(/^CREATE TABLE (?:IF NOT EXISTS )?"?([a-z_]+)"?\s*\((.*)\)$/i);
      if (table) {
        for (const col of table[2].matchAll(/(?:^|,)\s*([a-z_]+) (?:big)?serial\b/gi)) {
          declared.add(`${table[1]}_${col[1]}_seq`);
        }
      }
    }
    const used = new Set();
    for (const statement of statementsOf(schema)) {
      for (const m of statement.matchAll(/nextval\('([a-z_]+)'/gi)) used.add(m[1]);
      for (const m of statement.matchAll(/ON SEQUENCE ([a-z_]+)/gi)) used.add(m[1]);
    }
    expect([...used].filter((name) => !declared.has(name))).toEqual([]);
  });

  // WP-02B (read-only production preflight, 2026-12-15) verified that each of
  // these sequences is OWNED BY the column whose default uses it. SERIAL
  // columns get the same ownership implicitly; these three are declared
  // explicitly, so database.sql states it with ALTER SEQUENCE ... OWNED BY.
  it('owns the explicitly declared ID sequences by their columns, as verified in production (WP-02B)', () => {
    const statements = statementsOf(schema);
    const owned = statements.filter((st) => /^ALTER SEQUENCE\b/i.test(st));
    expect(owned).toEqual([
      'ALTER SEQUENCE users_user_id_seq OWNED BY "user".id',
      'ALTER SEQUENCE packinglist_item_id_seq OWNED BY packinglist.packinglist_id',
      'ALTER SEQUENCE map_items_id_seq OWNED BY map_items.id',
    ]);
    const at = (pattern) => statements.findIndex((st) => pattern.test(st));
    for (const [seq, table] of [
      ['users_user_id_seq', '"user"'],
      ['packinglist_item_id_seq', 'packinglist'],
      ['map_items_id_seq', 'map_items'],
    ]) {
      const created = at(new RegExp(`^CREATE SEQUENCE (?:IF NOT EXISTS )?${seq}\\b`));
      const tableAt = at(
        new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?${table.replace(/"/g, '\\"')} \\(`)
      );
      const ownedAt = at(new RegExp(`^ALTER SEQUENCE ${seq} OWNED BY`));
      expect(created, `${seq} declared`).toBeGreaterThanOrEqual(0);
      expect(tableAt, `${table} created`).toBeGreaterThan(created);
      expect(ownedAt, `${seq} owned after ${table} exists`).toBeGreaterThan(tableAt);
    }
  });

  describe('map_items matches the verified production metadata', () => {
    const statements = statementsOf(schema);
    const indexOf = (pattern) => statements.findIndex((st) => pattern.test(st));
    const seqAt = indexOf(/^CREATE SEQUENCE (?:IF NOT EXISTS )?map_items_id_seq\b/);
    const tableAt = indexOf(/^CREATE TABLE (?:IF NOT EXISTS )?map_items \(/);
    const joinAt = indexOf(/^CREATE TABLE (?:IF NOT EXISTS )?itinerary_map_items \(/);
    const firstUse = indexOf(/nextval\('map_items_id_seq'/);

    it('declares the sequence before its first use and the table before itinerary_map_items', () => {
      expect(
        statements.filter((st) => /^CREATE SEQUENCE[^,]*map_items_id_seq\b/.test(st))
      ).toHaveLength(1);
      expect(
        statements.filter((st) => /^CREATE TABLE (?:IF NOT EXISTS )?map_items \(/.test(st))
      ).toHaveLength(1);
      expect(seqAt).toBeGreaterThanOrEqual(0);
      expect(firstUse).toBe(tableAt);
      expect(seqAt).toBeLessThan(tableAt);
      expect(tableAt).toBeLessThan(joinAt);
      expect(statements[joinAt]).toContain('REFERENCES map_items(id)');
    });

    it('configures the sequence as production: integer, 1..2147483647, +1, start 1, cache 1, no cycle', () => {
      expect(statements[seqAt]).toBe(
        'CREATE SEQUENCE map_items_id_seq AS integer INCREMENT BY 1 MINVALUE 1 ' +
          'MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE'
      );
      // Environment-specific details stay out of the portable schema:
      // no role names, no current values. Ownership is structural, not
      // environment-specific, and is pinned exactly in the OWNED BY test.
      expect(schema).not.toMatch(/neondb_owner/);
      expect(schema).not.toMatch(/setval\(|RESTART/i);
      expect(schema.match(/OWNED BY/gi)).toHaveLength(3);
    });

    it('has exactly the production columns, types, nullability and defaults', () => {
      const body = statements[tableAt]
        .replace(/^CREATE TABLE map_items \( /, '')
        .replace(/ \)$/, '');
      expect(body.split(/, (?=[a-z_]+ |CONSTRAINT )/)).toEqual([
        "id integer NOT NULL DEFAULT nextval('map_items_id_seq'::regclass)",
        'title character varying(250) NOT NULL',
        'description character varying(250) NOT NULL',
        'longitude numeric(10,6) NOT NULL',
        'latitude numeric(10,6) NOT NULL',
        'created_at timestamp without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP',
        'CONSTRAINT map_items_pkey PRIMARY KEY (id)',
      ]);
    });

    it('has the primary key and no other constraint, identity or index', () => {
      expect(statements[tableAt]).not.toMatch(/IDENTITY|UNIQUE|CHECK|REFERENCES/i);
      // Coordinates are numeric(10,6) as in production, never another numeric form.
      expect(statements[tableAt]).not.toMatch(/numeric(?!\(10,6\))/i);
      expect(
        statements.filter(
          (st) => /^CREATE (UNIQUE )?INDEX/i.test(st) && /\bON map_items\b/.test(st)
        )
      ).toEqual([]);
      expect(statements.filter((st) => /^ALTER TABLE map_items\b/.test(st))).toEqual([]);
    });
  });

  describe('testtable matches the verified production metadata', () => {
    const statements = statementsOf(schema);
    const matching = statements.filter((st) =>
      /^CREATE TABLE (?:IF NOT EXISTS )?"?testtable"?\s*\(/i.test(st)
    );
    const table = matching[0] ?? '';

    it('is defined exactly once', () => {
      expect(matching).toHaveLength(1);
    });

    it('has exactly the production columns, types, nullability and identity', () => {
      const body = table.replace(/^CREATE TABLE testtable \( /, '').replace(/ \)$/, '');
      expect(body.split(/, (?=[a-z_]+ |CONSTRAINT )/)).toEqual([
        'id integer GENERATED ALWAYS AS IDENTITY NOT NULL',
        'name text',
        'description text',
        'latitude numeric(10,6)',
        'longitude numeric(10,6)',
        'CONSTRAINT testtable_pkey PRIMARY KEY (id)',
      ]);
    });

    it('adds no default, BY DEFAULT identity, sequence option or other constraint', () => {
      expect(table).not.toMatch(
        /DEFAULT|BY DEFAULT|START|INCREMENT|CACHE|UNIQUE|CHECK|REFERENCES|serial/i
      );
      expect(table).not.toMatch(/numeric(?!\(10,6\))/i);
    });

    it('relies on the primary key for its only index and is never altered or re-sequenced', () => {
      expect(
        statements.filter(
          (st) => /^CREATE (UNIQUE )?INDEX/i.test(st) && /\bON "?testtable"?\b/i.test(st)
        )
      ).toEqual([]);
      expect(statements.filter((st) => /^ALTER (TABLE|SEQUENCE) "?testtable/i.test(st))).toEqual(
        []
      );
      expect(statements.filter((st) => /^CREATE SEQUENCE[^,]*testtable/i.test(st))).toEqual([]);
    });
  });

  // Executing database.sql on PostgreSQL is covered by 'database.sql
  // initializes a fresh schema' in email-verification.pg.test.mjs (CMD-PG).

  it('carries the 005 tables, indexes, trigger and revokes exactly as the migration', () => {
    const pick = (sql) =>
      statementsOf(sql)
        .filter((statement) =>
          /email_verification|user_email_change_clears_verification_tokens/.test(statement)
        )
        .map((statement) =>
          statement
            .replace(/ IF NOT EXISTS/g, '')
            .replace(/^CREATE OR REPLACE /, 'CREATE ')
            .replace(/^DROP TRIGGER .*$/, '')
        )
        .filter((statement) => /^(CREATE|REVOKE)/.test(statement));
    const fromSchema = pick(schema);
    // The migration creates its trigger inside an IF NOT EXISTS guard so it
    // can be re-run; compare the CREATE TRIGGER itself.
    const unguarded = migration.replace(
      /DO \$\$\s*BEGIN\s*IF NOT EXISTS \([\s\S]*?\)\s*THEN\s*(CREATE TRIGGER [^;]*;)\s*END IF;\s*END\s*\$\$;/,
      '$1'
    );
    expect(unguarded).not.toBe(migration);
    const fromMigration = pick(unguarded);
    expect(fromSchema.length).toBeGreaterThanOrEqual(11);
    expect(fromSchema.some((st) => st.startsWith('CREATE FUNCTION') && st.includes('DELETE'))).toBe(
      true
    );
    expect(fromSchema).toEqual(fromMigration);
  });
});

describe('synthetic database runbook (R1, REQ-18, REQ-20)', () => {
  const doc = fs.readFileSync(path.join(REPO_DIR, 'docs/email-verification.md'), 'utf8');
  const shellBlocks = [...doc.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]);
  // Joined continuation lines, comments dropped.
  const commandLines = shellBlocks
    .flatMap((block) => block.replace(/\\\n\s*/g, ' ').split('\n'))
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const adminLines = commandLines.filter((line) =>
    /(^|\s)(createdb|psql|dropdb|pg_restore)\s/.test(line)
  );

  it('documents the administrative commands', () => {
    expect(adminLines.some((line) => /\bcreatedb\s/.test(line))).toBe(true);
    expect(adminLines.filter((line) => /\bpsql\s/.test(line)).length).toBeGreaterThanOrEqual(3);
  });

  it.each([
    [
      'runs under env -i, so no inherited PG* variable or service file applies',
      /^env -i PATH="\$PATH" HOME="\$HOME" /,
    ],
    ['pins the loopback host', / -h 127\.0\.0\.1 /],
    ['pins the port', / -p 5432 /],
    ['pins the user', / -U <user> /],
  ])('every createdb/psql line %s', (_label, pattern) => {
    for (const line of adminLines) expect(line, line).toMatch(pattern);
  });

  it('psql never reads ~/.psqlrc and stops on the first error', () => {
    for (const line of adminLines.filter((l) => /\bpsql\s/.test(l))) {
      expect(line, line).toMatch(/ -X /);
      expect(line, line).toMatch(/-v ON_ERROR_STOP=1/);
    }
  });

  it('never targets DATABASE_URL, a connection string or the default database', () => {
    for (const line of adminLines) {
      expect(line).not.toMatch(/DATABASE_URL|postgres(ql)?:\/\/|service=/);
      expect(line).toMatch(/ -d ww_synth_<name>|--maintenance-db=postgres ww_synth_<name>$/);
    }
  });

  it('sets the marker only after checking the connected identity, in the same statement', () => {
    const marker = doc.indexOf("'wanderwise-synthetic-disposable'");
    const block = shellBlocks.find((b) => b.includes('wanderwise-synthetic-disposable'));
    expect(marker).toBeGreaterThan(-1);
    expect(block).toMatch(/current_database\(\)/);
    expect(block).toMatch(/inet_server_addr\(\)/);
    expect(block).toMatch(/RAISE EXCEPTION/);
    expect(block.indexOf('RAISE EXCEPTION')).toBeLessThan(block.indexOf('COMMENT ON DATABASE'));
  });
});

describe('module boundaries', () => {
  it('requireExpectedAccount is shared, not duplicated', () => {
    const userRouter = fs.readFileSync(path.join(SERVER_DIR, 'routes/user.router.js'), 'utf8');
    expect(userRouter).toContain("require('../modules/expected-account')");
    expect(userRouter).not.toMatch(/function requireExpectedAccount/);
  });

  it('the repository docs exist', () => {
    expect(fs.existsSync(path.join(REPO_DIR, 'docs/email-verification.md'))).toBe(true);
  });
});
