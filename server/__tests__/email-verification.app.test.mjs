/* global Buffer, console, process */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// WW-02B.2 application-level tests: the real createApp (server/app.js) with
// injected pieces, so middleware order, body-parser errors, the flag-off gate
// ahead of the session, IP accounting, forwarded headers, session side
// effects, static files and the SPA catch-all are tested as the server runs
// them.
//
// Fail-safe by construction (REQ-24):
// - this file throws at load time if DATABASE_URL is set;
// - server/modules/pool.js is required first and its query/connect replaced
//   with throwing spies before server/app.js or any router is required;
// - dotenv, server/server.js and server/modules/session-middleware.js are
//   never required (server.js is only read as text);
// - the session is an express-session MemoryStore, passport is a fake, and
//   sendEmail and the transport are injected fakes, so no real email path
//   can run;
// - servers bind only to 127.0.0.1:0.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb } from './helpers/fake-verification-db.mjs';
import { listen, send } from './helpers/http.mjs';

if (process.env.DATABASE_URL !== undefined) {
  throw new Error('email-verification.app.test.mjs refuses to run with DATABASE_URL set');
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

// Only now: the app, the routers and their dependencies.
const session = require('express-session');
const {
  createApp,
  getHealthChecks,
  DEFAULT_BUILD_DIR,
  EMAIL_VERIFICATION_PATH,
} = require('../app.js');
const verification = require('../modules/email-verification.js');
const { createEmailVerificationRouter } = require('../routes/email-verification.router.js');
const { createShutdownGate } = require('../modules/shutdown.js');
const EXISTING_ROUTERS = [
  ['/api/user', require('../routes/user.router.js')],
  ['/api/trips', require('../routes/trip.router.js')],
  ['/api/packing-list', require('../routes/packingList.router.js')],
  ['/api/itinerary', require('../routes/itinerary.router.js')],
  ['/api/user-items', require('../routes/userItems.router.js')],
  ['/api/map_item', require('../routes/map.router.js')],
  ['/api/map-update', require('../routes/map.update.router.js')],
  ['/api/upload-csv', require('../routes/upload.router.js')],
  ['/api/collaborators', require('../routes/collaborators.router.js')],
  ['/api/trip-categories', require('../routes/tripCategory.router.js')],
  ['/api/checklist', require('../routes/todo.router.js')],
  ['/api/itinerary_map_items', require('../routes/itineraryMapItemsRouter.js')],
];

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_DIR = path.resolve(SERVER_DIR, '..');
const THIS_FILE = fileURLToPath(import.meta.url);

const MOUNT = EMAIL_VERIFICATION_PATH;
const CONFIRM = `${MOUNT}/confirm`;
const REQUEST = `${MOUNT}/request`;
const SENTINEL = 'SENTINEL_ww02b2_app_7d1e';
const OVERSIZED = `{"token":"${SENTINEL}${'a'.repeat(110 * 1024)}"}`;
const addressFor = (id) => `synthetic.app${id}@example.test`;

const baseEnv = (overrides = {}) => ({
  NODE_ENV: 'development',
  EMAIL_VERIFICATION_ENABLED: 'true',
  APP_ORIGIN: 'http://localhost:5173',
  EMAIL_DELIVERY: 'resend',
  RESEND_API_KEY: 're_synthetic_app_key_0001',
  EMAIL_FROM: 'WanderWise <notify@example.test>',
  EMAIL_DEV_ALLOWED_RECIPIENTS: [1, 2, 3, 4].map(addressFor).join(','),
  ...overrides,
});

const INVALID_TOKEN_BODY = {
  code: 'INVALID_TOKEN',
  message: 'This verification link is invalid or has expired',
};
const INVALID_REQUEST_BODY = { code: 'INVALID_REQUEST', message: 'The request could not be read' };
const NOT_FOUND_BODY = { code: 'NOT_FOUND', message: 'Not found' };

// --- Output capture ----------------------------------------------------------
// Every console call and every direct stdout/stderr write during the tests.
const captured = [];
const issuedSecrets = [];
let spies = [];

beforeEach(() => {
  spies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
    vi.spyOn(console, method).mockImplementation((...args) => {
      captured.push(args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' '));
    })
  );
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    spies.push(
      vi.spyOn(stream, 'write').mockImplementation((chunk, ...rest) => {
        captured.push(String(chunk));
        return original(chunk, ...rest);
      })
    );
  }
});

let openServers = [];
let openHealthChecks = [];
afterEach(async () => {
  for (const server of openServers) await server.close();
  openServers = [];
  // Health v2 startup verification retries must not outlive the test.
  for (const checks of openHealthChecks) checks.stop();
  openHealthChecks = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(realPoolCalls).toEqual({ query: 0, connect: 0 });
});

// --- Harness -----------------------------------------------------------------
function fakePassport() {
  const loginSpy = vi.fn();
  const initialize = function fakePassportInitialize(req, res, next) {
    req.login = loginSpy;
    req.logIn = loginSpy;
    next();
  };
  const sessionMw = function fakePassportSession(req, res, next) {
    const id = req.session && req.session.passport ? req.session.passport.user : undefined;
    req.user = id ? { id, username: `synthetic${id}` } : undefined;
    req.isAuthenticated = () => req.user !== undefined;
    next();
  };
  return {
    loginSpy,
    initialize,
    sessionMw,
    passport: { initialize: () => initialize, session: () => sessionMw },
  };
}

// The real session options from session-middleware.js, with a MemoryStore and
// a synthetic secret. POST /__test__/login (handled inside the session
// middleware, so no route is added to the app) signs a user in.
function fakeSession() {
  const store = new session.MemoryStore();
  const storeSpies = ['get', 'set', 'touch', 'destroy'].map((name) => vi.spyOn(store, name));
  const real = session({
    store,
    secret: 'synthetic-app-test-secret',
    name: 'user',
    saveUninitialized: false,
    resave: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, httpOnly: true, sameSite: 'lax', secure: false },
  });
  const calls = [];
  const middleware = function injectedSession(req, res, next) {
    calls.push(req.originalUrl);
    real(req, res, (err) => {
      if (err) return next(err);
      if (req.method === 'POST' && req.path === '/__test__/login') {
        req.session.passport = { user: Number(req.get('x-login-as')) };
        return res.status(204).end();
      }
      return next();
    });
  };
  const storeCalls = () => storeSpies.reduce((n, spy) => n + spy.mock.calls.length, 0);
  const resetCounts = () => {
    calls.length = 0;
    for (const spy of storeSpies) spy.mockClear();
  };
  return { store, middleware, calls, storeCalls, resetCounts };
}

// A synthetic pool for /healthz only (WP-01B). It never reaches a database.
function fakeHealthPool({ healthy = true } = {}) {
  const queries = [];
  return {
    queries,
    query: vi.fn(async (q) => {
      queries.push(q);
      if (!healthy) throw new Error('synthetic health failure');
      return { rows: [{ '?column?': 1 }] };
    }),
  };
}

async function harness({
  env = baseEnv(),
  users = [1, 2, 3, 4],
  buildDir,
  healthPool = fakeHealthPool(),
} = {}) {
  // A per-harness shutdown state, so flipping it never touches the
  // module-level state that registerShutdownHandlers uses.
  const shutdownState = { shuttingDown: false };
  const db = createFakeDb();
  for (const id of users) db.addUser(id, { email: addressFor(id) });
  const sent = [];
  const sendEmail = vi.fn(async (message) => {
    sent.push(message);
    return { ok: true, accepted: true, id: 'msg_synthetic_app' };
  });
  const transport = vi.fn(() => {
    throw new Error('the injected transport must never be called');
  });
  const ev = createEmailVerificationRouter({ pool: db.pool, sendEmail, env, transport });
  const sweep = vi.spyOn(verification, 'sweepExpired').mockImplementation(async () => {});
  const acquires = { confirm: 0, request: 0 };
  for (const [name, limiter] of [
    ['confirm', ev.internals.confirmLimiter],
    ['request', ev.internals.requestLimiter],
  ]) {
    const original = limiter.tryAcquire;
    vi.spyOn(limiter, 'tryAcquire').mockImplementation((key) => {
      acquires[name] += 1;
      return original(key);
    });
  }
  const sess = fakeSession();
  const pp = fakePassport();
  const dir = buildDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ww-app-build-'));
  if (!buildDir) fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><p>spa</p>');
  const app = createApp({
    env,
    sessionMiddleware: sess.middleware,
    passport: pp.passport,
    emailVerification: ev,
    pool: healthPool,
    shutdownGate: createShutdownGate(shutdownState),
    buildDir: dir,
  });
  const health = getHealthChecks(app);
  openHealthChecks.push(health);
  const server = await listen(app);
  openServers.push(server);
  const call = (options) => send(server.port, options);
  const login = async (id) => {
    const res = await call({
      method: 'POST',
      path: '/__test__/login',
      headers: { 'x-login-as': String(id) },
    });
    expect(res.status).toBe(204);
    return res.headers['set-cookie'][0].split(';')[0];
  };
  const issue = async (id, cookie) => {
    const res = await call({
      method: 'POST',
      path: REQUEST,
      headers: { Cookie: cookie, 'X-Expected-User-Id': String(id) },
      json: {},
    });
    expect(res.status).toBe(202);
    const message = sent[sent.length - 1];
    const token = message.text.match(/#token=([A-Za-z0-9_-]{43})/)[1];
    issuedSecrets.push(token, message.to, message.subject, message.text, message.html);
    const hash = createHash('sha256').update(token, 'ascii').digest();
    issuedSecrets.push(hash.toString('hex'), hash.toString('base64'), hash.toString('base64url'));
    issuedSecrets.push(`http://localhost:5173/verify-email#token=${token}`);
    return token;
  };
  return {
    app,
    db,
    ev,
    env,
    sent,
    sendEmail,
    transport,
    sweep,
    acquires,
    sess,
    pp,
    dir,
    call,
    login,
    issue,
    healthPool,
    health,
    shutdownState,
  };
}

// Health v2 (WP-02H.3B) runs one startup database check when createApp
// mounts it, before any request. Wait for it to finish, so each test can
// tell that startup query apart from any database work its request causes.
async function startupCheckSettled(h, { latched = true } = {}) {
  await vi.waitFor(() => {
    expect(h.healthPool.query).toHaveBeenCalledTimes(1);
    expect(h.health.isLatched()).toBe(latched);
  });
  expect(h.healthPool.queries.map((q) => q.text)).toEqual(['SELECT 1']);
}

const zeroEffects = (h) => {
  expect(h.db.log).toEqual([]);
  expect(h.db.counters.connects).toBe(0);
  expect(h.sendEmail).not.toHaveBeenCalled();
  expect(h.transport).not.toHaveBeenCalled();
  expect(h.sweep).not.toHaveBeenCalled();
  expect(h.acquires).toEqual({ confirm: 0, request: 0 });
  expect(h.ev.internals.confirmLimiter.size()).toBe(0);
  expect(h.ev.internals.requestLimiter.size()).toBe(0);
};

// ===========================================================================
describe('fail-safe loading (REQ-24, AC-34)', () => {
  const source = fs.readFileSync(THIS_FILE, 'utf8');
  const code = source.replace(/^\s*\/\/.*$/gm, '');

  it('throws on DATABASE_URL and installs the pool spies before loading the app', () => {
    const guard = code.indexOf('process.env.DATABASE_URL !== undefined');
    const poolRequire = code.indexOf("require('../modules/pool.js')");
    const querySpy = code.indexOf('pool.query = () =>');
    const connectSpy = code.indexOf('pool.connect = () =>');
    const firstApp = code.indexOf("require('../app.js')");
    const firstRouter = code.search(/require\('\.\.\/routes\//);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(poolRequire);
    expect(poolRequire).toBeLessThan(querySpy);
    expect(querySpy).toBeLessThan(firstApp);
    expect(connectSpy).toBeLessThan(firstApp);
    expect(connectSpy).toBeLessThan(firstRouter);
  });

  it('never loads dotenv, server.js or session-middleware.js', () => {
    const forbidden = ['dotenv', 'server.js', 'session-middleware'];
    const requires = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    for (const name of forbidden) {
      expect(requires.filter((spec) => spec.includes(name))).toEqual([]);
    }
    const loaded = Object.keys(require.cache);
    expect(loaded.filter((file) => file.endsWith(path.join('server', 'server.js')))).toEqual([]);
    expect(loaded.filter((file) => file.includes('session-middleware'))).toEqual([]);
    expect(loaded.filter((file) => file.includes(`${path.sep}dotenv${path.sep}`))).toEqual([]);
  });

  it('a test bug that reaches the real pool throws instead of connecting', () => {
    expect(() => pool.query('SELECT 1')).toThrow(/must never run/);
    expect(() => pool.connect()).toThrow(/must never run/);
    realPoolCalls.query = 0;
    realPoolCalls.connect = 0;
  });
});

// ===========================================================================
describe('middleware order (REQ-19, AC-24)', () => {
  it('matches the approved order exactly', async () => {
    const h = await harness();
    const labels = h.app._router.stack.map((layer) => {
      const handle = layer.handle;
      if (handle === h.ev.bodyErrorHandler) return 'bodyErrorHandler';
      if (handle === h.ev.disabledGate) return 'disabledGate';
      if (handle === h.ev.router) return 'verificationRouter';
      if (handle === h.ev.errorHandler) return 'verificationErrorHandler';
      if (handle === h.sess.middleware) return 'session';
      if (handle === h.pp.initialize) return 'passport.initialize';
      if (handle === h.pp.sessionMw) return 'passport.session';
      const existing = EXISTING_ROUTERS.findIndex(([, router]) => router === handle);
      if (existing >= 0) return `existing:${EXISTING_ROUTERS[existing][0]}`;
      if (layer.route)
        return `catchAll:${Object.keys(layer.route.methods).join(',')}:${layer.route.path}`;
      return layer.name;
    });
    expect(labels).toEqual([
      'query',
      'expressInit',
      'shutdownGate',
      'catchAll:get:/healthz',
      'catchAll:get:/livez',
      'catchAll:get:/readyz',
      'corsExceptVerificationPreflight',
      'jsonParser',
      'urlencodedParser',
      'bodyErrorHandler',
      'disabledGate',
      'serveStatic',
      'session',
      'passport.initialize',
      'passport.session',
      'verificationRouter',
      'verificationErrorHandler',
      ...EXISTING_ROUTERS.map(([mount]) => `existing:${mount}`),
      'catchAll:get:*',
    ]);
  });

  it('mounts each router at its existing path, the verification entries at theirs', async () => {
    const h = await harness();
    const stack = h.app._router.stack;
    const layerFor = (handle) => stack.find((layer) => layer.handle === handle);
    for (const handle of [
      h.ev.bodyErrorHandler,
      h.ev.disabledGate,
      h.ev.router,
      h.ev.errorHandler,
    ]) {
      const layer = layerFor(handle);
      expect(layer.regexp.test(CONFIRM)).toBe(true);
      expect(layer.regexp.test(REQUEST)).toBe(true);
      expect(layer.regexp.test('/api/user/login')).toBe(false);
      expect(layer.regexp.test('/api/user')).toBe(false);
    }
    for (const [mount, router] of EXISTING_ROUTERS) {
      const layer = layerFor(router);
      expect(layer.regexp.test(mount)).toBe(true);
      expect(layer.regexp.test(`${mount}/x`)).toBe(true);
    }
  });

  it('trust proxy is set only for NODE_ENV=production', async () => {
    const dev = await harness();
    expect(dev.app.get('trust proxy')).toBe(false);
    const prod = await harness({ env: baseEnv({ NODE_ENV: 'production' }) });
    expect(prod.app.get('trust proxy')).toBe(1);
  });

  it('keeps the CORS origin and credentials', async () => {
    const h = await harness();
    const res = await h.call({
      method: 'GET',
      path: '/api/trips',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('server.js loads dotenv first and builds the app only through createApp', () => {
    const source = fs.readFileSync(path.join(SERVER_DIR, 'server.js'), 'utf8');
    const code = source.replace(/^\s*\/\/.*$/gm, '');
    // Built from pieces so this file's own source scan never sees the text.
    const dotenv = code.indexOf(['require(', "'dotenv'", ').config()'].join(''));
    expect(dotenv).toBeGreaterThan(-1);
    for (const spec of ['./app', './modules/session-middleware', './strategies/user.strategy']) {
      const index = code.indexOf(`require('${spec}')`);
      expect(index).toBeGreaterThan(dotenv);
    }
    expect(code).toMatch(/createApp\(\{/);
    expect(code).not.toMatch(/require\('express'\)|express\(\)|app\.use\(|app\.get\(/);
    expect(code).toContain('process.env.PORT || 8080');
    expect(code).toContain('console.log(`Server listening on port: ${PORT}`)');
  });

  it('server.js keeps the WP-01C lifecycle and passes the one shared pool', () => {
    const source = fs.readFileSync(path.join(SERVER_DIR, 'server.js'), 'utf8');
    const code = source.replace(/^\s*\/\/.*$/gm, '');
    expect(code).toContain("const pool = require('./modules/pool');");
    expect(code.match(/require\('\.\/modules\/pool'\)/g)).toHaveLength(1);
    expect(code).toMatch(/createEmailVerificationRouter\(\{ pool, env: process\.env \}\)/);
    const createCall = code.slice(code.indexOf('createApp({'));
    expect(createCall.slice(0, createCall.indexOf('});'))).toMatch(/\n\s*pool,\n/);
    const listenAt = code.indexOf('const server = app.listen(');
    // Graceful shutdown also stops health v2 startup verification retries,
    // using the handlers createApp mounted on this same app.
    const registerCall =
      'registerShutdownHandlers({ server, pool, stopHealthChecks: getHealthChecks(app).stop });';
    const registerAt = code.indexOf(registerCall);
    expect(code).toContain("const { createApp, getHealthChecks } = require('./app');");
    expect(code.match(/registerShutdownHandlers\(/g)).toHaveLength(1);
    expect(code.match(/getHealthChecks\(/g)).toHaveLength(1);
    expect(listenAt).toBeGreaterThan(code.indexOf('const app = createApp({'));
    expect(registerAt).toBeGreaterThan(listenAt);
  });
});

// ===========================================================================
describe('WP-01C shutdown gate and WP-01B health in createApp', () => {
  const shutdown = require('../modules/shutdown.js');

  const layerNames = (app) =>
    app._router.stack.map((l) => (l.route ? `route:${l.route.path}` : l.name));

  it('mounts the shutdown gate first and /healthz, /livez, /readyz before cors and the session', async () => {
    const h = await harness();
    const names = layerNames(h.app);
    // query and expressInit are Express 4's own layers.
    expect(names.slice(0, 7)).toEqual([
      'query',
      'expressInit',
      'shutdownGate',
      'route:/healthz',
      'route:/livez',
      'route:/readyz',
      'corsExceptVerificationPreflight',
    ]);
    const sessionAt = names.indexOf('injectedSession');
    expect(sessionAt).toBeGreaterThan(-1);
    for (const route of ['route:/healthz', 'route:/livez', 'route:/readyz']) {
      expect(names.filter((name) => name === route)).toHaveLength(1);
      expect(names.indexOf(route)).toBeLessThan(sessionAt);
    }
  });

  it('defaults to the module-level gate that registerShutdownHandlers drives', () => {
    const app = createApp({
      env: baseEnv(),
      sessionMiddleware: (req, res, next) => next(),
      passport: { initialize: () => (q, s, n) => n(), session: () => (q, s, n) => n() },
      emailVerification: createEmailVerificationRouter({
        pool: createFakeDb().pool,
        sendEmail: async () => ({ ok: true }),
        env: baseEnv(),
        transport: () => {
          throw new Error('never');
        },
      }),
      pool: fakeHealthPool(),
    });
    expect(app._router.stack[2].handle).toBe(shutdown.shutdownGate);
    expect(shutdown.shutdownState.shuttingDown).toBe(false);
  });

  it('createApp refuses to build without a pool or with a bad gate', () => {
    const base = {
      env: baseEnv(),
      sessionMiddleware: () => {},
      passport: { initialize: () => {}, session: () => {} },
      emailVerification: {
        router() {},
        bodyErrorHandler() {},
        disabledGate() {},
        errorHandler() {},
      },
    };
    expect(() => createApp(base)).toThrow(/createApp needs pool/);
    expect(() => createApp({ ...base, pool: {} })).toThrow(/createApp needs pool/);
    expect(() => createApp({ ...base, pool: fakeHealthPool(), shutdownGate: null })).toThrow(
      /createApp needs shutdownGate/
    );
  });

  for (const flag of ['false', 'true']) {
    it(`GET /healthz answers without session, passport or cookies (flag ${flag})`, async () => {
      const h = await harness({ env: baseEnv({ EMAIL_VERIFICATION_ENABLED: flag }) });
      // The one startup query has latched readiness; the poll adds none.
      await startupCheckSettled(h);
      const res = await h.call({
        method: 'GET',
        path: '/healthz',
        headers: { Origin: 'http://localhost:5173' },
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ status: 'ok' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-health-contract']).toBe('2');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(h.sess.calls).toEqual([]);
      expect(h.sess.storeCalls()).toBe(0);
      expect(h.healthPool.query).toHaveBeenCalledTimes(1);
      expect(h.healthPool.queries[0].text).toBe('SELECT 1');
      expect(realPoolCalls).toEqual({ query: 0, connect: 0 });
      zeroEffects(h);
    });
  }

  it('GET /healthz returns a generic 503 when the startup database check fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const h = await harness({ healthPool: fakeHealthPool({ healthy: false }) });
      // The first startup attempt failed, so readiness is not latched.
      // Stopping now cancels the scheduled retry, so any further query
      // could only come from the request.
      await startupCheckSettled(h, { latched: false });
      h.health.stop();
      const res = await h.call({ method: 'GET', path: '/healthz' });
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ status: 'unavailable' });
      expect(res.text).not.toMatch(/synthetic health failure/);
      expect(res.headers['x-health-contract']).toBe('2');
      expect(h.sess.calls).toEqual([]);
      expect(h.healthPool.query).toHaveBeenCalledTimes(1);
      expect(h.health.isLatched()).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  // Positive control for the gated /readyz case below: with a valid token
  // and a fresh nonce, /readyz does one fresh database check of its own.
  const READINESS_TOKEN = 'synthetic-readiness-token-for-tests-0001';
  const readyzHeaders = () => ({
    'X-Readiness-Token': READINESS_TOKEN,
    'X-Readiness-Nonce': randomBytes(24).toString('base64url'),
  });
  it('GET /readyz with a valid token and fresh nonce does exactly one fresh database check', async () => {
    vi.stubEnv('READINESS_TOKEN', READINESS_TOKEN);
    const h = await harness();
    await startupCheckSettled(h);
    const res = await h.call({ method: 'GET', path: '/readyz', headers: readyzHeaders() });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ status: 'ok', contract: 2 });
    expect(h.healthPool.query).toHaveBeenCalledTimes(2);
    expect(h.sess.calls).toEqual([]);
  });

  const GATED = [
    ['GET', '/healthz', {}],
    ['GET', '/livez', {}],
    // Valid credentials: without the gate this would run a fresh check.
    ['GET', '/readyz', { headers: readyzHeaders }],
    ['POST', '/api/user/email-verification/request', { json: {} }],
    ['POST', '/api/user/email-verification/confirm', { json: { token: 'A'.repeat(43) } }],
    ['OPTIONS', '/api/user/email-verification/request', {}],
    ['GET', '/api/trips', {}],
    ['GET', '/index.html', {}],
    ['GET', '/some/spa/route', {}],
  ];
  for (const flag of ['false', 'true']) {
    for (const [method, reqPath, extra] of GATED) {
      it(`once shutting down, ${method} ${reqPath} gets 503 before any other work (flag ${flag})`, async () => {
        vi.stubEnv('READINESS_TOKEN', READINESS_TOKEN);
        const h = await harness({ env: baseEnv({ EMAIL_VERIFICATION_ENABLED: flag }) });
        // Before shutdown, the only database work is health v2's one
        // startup check (accepted WP-02H.3B behavior).
        await startupCheckSettled(h);
        h.shutdownState.shuttingDown = true;
        const { headers: extraHeaders, ...rest } = extra;
        const res = await h.call({
          method,
          path: reqPath,
          headers: { Origin: 'http://localhost:5173', ...(extraHeaders ? extraHeaders() : {}) },
          ...rest,
        });
        expect(res.status).toBe(503);
        expect(JSON.parse(res.text)).toEqual({ status: 'unavailable' });
        expect(res.headers.connection).toBe('close');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(res.headers['set-cookie']).toBeUndefined();
        expect(h.sess.calls).toEqual([]);
        expect(h.sess.storeCalls()).toBe(0);
        // The gated request adds no database work: still only the startup
        // query, on the health pool, and none on the real pool.
        expect(h.healthPool.query).toHaveBeenCalledTimes(1);
        expect(h.healthPool.queries.map((q) => q.text)).toEqual(['SELECT 1']);
        expect(realPoolCalls).toEqual({ query: 0, connect: 0 });
        zeroEffects(h);
      });
    }
  }
});

// ===========================================================================
describe('build directory, static files and catch-all (REQ-23, AC-32)', () => {
  it('the default buildDir is absolute and <repo>/build', () => {
    expect(path.isAbsolute(DEFAULT_BUILD_DIR)).toBe(true);
    expect(DEFAULT_BUILD_DIR).toBe(path.resolve(REPO_DIR, 'build'));
  });

  it('the default buildDir does not depend on process.cwd()', () => {
    const script = [
      `const pool = require(${JSON.stringify(path.join(SERVER_DIR, 'modules', 'pool.js'))});`,
      "pool.query = pool.connect = () => { throw new Error('no database'); };",
      `const { DEFAULT_BUILD_DIR } = require(${JSON.stringify(path.join(SERVER_DIR, 'app.js'))});`,
      'process.stdout.write(JSON.stringify({ dir: DEFAULT_BUILD_DIR, cwd: process.cwd() }));',
    ].join('\n');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-app-cwd-'));
    const child = spawnSync(process.execPath, ['-e', script], {
      cwd,
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(child.status).toBe(0);
    const out = JSON.parse(child.stdout);
    expect(fs.realpathSync(out.cwd)).toBe(fs.realpathSync(cwd));
    expect(out.dir).toBe(path.resolve(REPO_DIR, 'build'));
  });

  it('serves static files and the SPA index from an injected buildDir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-app-build-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><p>synthetic spa</p>');
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("synthetic asset");');
    const h = await harness({ buildDir: dir });
    const asset = await h.call({ method: 'GET', path: '/assets/app.js' });
    expect(asset.status).toBe(200);
    expect(asset.text).toBe('console.log("synthetic asset");');
    const spa = await h.call({ method: 'GET', path: '/trips/42/somewhere' });
    expect(spa.status).toBe(200);
    expect(spa.text).toBe('<!doctype html><p>synthetic spa</p>');
    // /verify-email (WW-02B.3) is served by the catch-all until then.
    const verifyPage = await h.call({ method: 'GET', path: '/verify-email' });
    expect(verifyPage.text).toBe('<!doctype html><p>synthetic spa</p>');
  });
});

// ===========================================================================
describe('flag-off gate ahead of the session (REQ-16, AC-21, AC-33)', () => {
  const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const BODIES = [
    ['no body', {}],
    ['a well-formed body', { json: { token: 'A'.repeat(43) } }],
    [
      'malformed JSON',
      { headers: { 'Content-Type': 'application/json' }, body: `{"token":"${SENTINEL}` },
    ],
    ['an oversized body', { headers: { 'Content-Type': 'application/json' }, body: OVERSIZED }],
  ];

  it.each([
    ['unset', undefined],
    ['TRUE', 'TRUE'],
    ['1', '1'],
    ['true with a space', 'true '],
    ['false', 'false'],
  ])(
    'flag %s: every method and body on both paths is 404 with no side effects',
    async (_l, flag) => {
      const env = baseEnv();
      if (flag === undefined) delete env.EMAIL_VERIFICATION_ENABLED;
      else env.EMAIL_VERIFICATION_ENABLED = flag;
      const h = await harness({ env });
      for (const target of [
        CONFIRM,
        REQUEST,
        `${CONFIRM}?token=${'A'.repeat(43)}`,
        `${REQUEST}/`,
      ]) {
        for (const method of METHODS) {
          for (const [, options] of BODIES) {
            const res = await h.call({ method, path: target, ...options });
            expect(res.status, `${method} ${target}`).toBe(404);
            if (method !== 'HEAD') expect(res.body).toEqual(NOT_FOUND_BODY);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(res.headers['set-cookie']).toBeUndefined();
          }
        }
      }
      zeroEffects(h);
      expect(h.sess.calls).toEqual([]);
      expect(h.sess.storeCalls()).toBe(0);
    }
  );

  it('with a valid session cookie: 404 without the session middleware or store', async () => {
    const env = baseEnv();
    const h = await harness({ env });
    const cookie = await h.login(1);
    env.EMAIL_VERIFICATION_ENABLED = 'false';
    h.sess.resetCounts();
    for (const target of [CONFIRM, REQUEST]) {
      for (const method of METHODS) {
        for (const [, options] of BODIES) {
          const headers = { ...(options.headers ?? {}), Cookie: cookie, 'X-Expected-User-Id': '1' };
          const res = await h.call({ method, path: target, ...options, headers });
          expect(res.status).toBe(404);
        }
      }
    }
    expect(h.sess.calls).toEqual([]);
    expect(h.sess.storeCalls()).toBe(0);
    zeroEffects(h);

    // The same cookie on existing paths still reaches the session as before.
    const me = await h.call({ method: 'GET', path: '/api/user', headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(1);
    expect(h.sess.calls).toEqual(['/api/user']);
    expect(h.sess.storeCalls()).toBeGreaterThan(0);
    h.sess.resetCounts();
    // An SPA path: session, passport, then the catch-all, as before.
    const other = await h.call({ method: 'GET', path: '/trips/7', headers: { Cookie: cookie } });
    expect(other.status).toBe(200);
    expect(h.sess.calls).toEqual(['/trips/7']);
    expect(h.sess.storeCalls()).toBeGreaterThan(0);
  });

  it('with the flag on, the gate passes requests to the session and the router', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    h.sess.resetCounts();
    const res = await h.call({
      method: 'POST',
      path: REQUEST,
      headers: { Cookie: cookie, 'X-Expected-User-Id': '1' },
      json: {},
    });
    expect(res.status).toBe(202);
    expect(h.sess.calls).toEqual([REQUEST]);
    expect(h.sess.storeCalls()).toBeGreaterThan(0);
  });

  it('OPTIONS, plain or a browser preflight, is 404 with both headers, ahead of the session', async () => {
    // REQ-16 / AC-21 / AC-33: every method, OPTIONS included, is 404 with the
    // flag off, and REQ-8: every response carries both headers. cors() no
    // longer ends OPTIONS on these two paths with its own 204.
    const h = await harness({ env: baseEnv({ EMAIL_VERIFICATION_ENABLED: 'false' }) });
    const cookie = await h.login(1);
    h.sess.resetCounts();
    const preflight = {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    };
    for (const target of [CONFIRM, REQUEST, `${MOUNT}/Confirm`]) {
      for (const headers of [{}, preflight, { ...preflight, Cookie: cookie }]) {
        const res = await h.call({ method: 'OPTIONS', path: target, headers });
        expect(res.status, target).toBe(404);
        expect(res.body).toEqual(NOT_FOUND_BODY);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(res.headers['access-control-allow-methods']).toBeUndefined();
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    }
    zeroEffects(h);
    expect(h.sess.calls).toEqual([]);
    expect(h.sess.storeCalls()).toBe(0);
  });

  it('OPTIONS with the flag on is 405 Allow: POST with both headers, ahead of the session', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    h.sess.resetCounts();
    const preflight = {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    };
    for (const target of [CONFIRM, REQUEST]) {
      for (const headers of [{}, preflight, { ...preflight, Cookie: cookie }]) {
        const res = await h.call({ method: 'OPTIONS', path: target, headers });
        expect(res.status, target).toBe(405);
        expect(res.headers.allow).toBe('POST');
        expect(res.body).toEqual({
          code: 'METHOD_NOT_ALLOWED',
          message: 'Use POST for this endpoint',
        });
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers['access-control-allow-methods']).toBeUndefined();
      }
    }
    zeroEffects(h);
    expect(h.sess.calls).toEqual([]);
    expect(h.sess.storeCalls()).toBe(0);
  });

  it('CORS is unchanged on every other path, OPTIONS included', async () => {
    const h = await harness();
    const preflight = {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    };
    for (const target of [
      '/api/user/login',
      '/api/user',
      '/api/trips',
      '/api/user/email-verificationx',
    ]) {
      const res = await h.call({ method: 'OPTIONS', path: target, headers: preflight });
      expect(res.status, target).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    }
    // Non-OPTIONS requests on the verification paths keep the CORS headers.
    const res = await h.call({
      method: 'POST',
      path: CONFIRM,
      headers: { Origin: 'http://localhost:5173' },
      json: {},
    });
    expect(res.status).toBe(400);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(h.sess.calls).toEqual([]);
  });
});

// ===========================================================================
describe('methods (REQ-8, AC-16)', () => {
  it('GET and HEAD, also with ?token=, are 405 with Allow: POST and touch nothing', async () => {
    const h = await harness();
    const token = 'A'.repeat(43);
    for (const target of [
      CONFIRM,
      REQUEST,
      `${CONFIRM}?token=${token}`,
      `${REQUEST}?token=${token}`,
    ]) {
      for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH']) {
        const res = await h.call({ method, path: target });
        expect(res.status, `${method} ${target}`).toBe(405);
        expect(res.headers.allow).toBe('POST');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
      }
    }
    zeroEffects(h);
  });
});

// ===========================================================================
describe('body-parser errors through createApp (A-25, AC-23)', () => {
  const MALFORMED = [
    [
      'malformed JSON with a sentinel',
      { 'Content-Type': 'application/json' },
      `{"token":"${SENTINEL}`,
    ],
    ['a body over 100kb', { 'Content-Type': 'application/json' }, OVERSIZED],
    [
      'an unsupported charset',
      { 'Content-Type': 'application/json; charset=latin1' },
      `{"token":"${SENTINEL}"}`,
    ],
    [
      'an unsupported Content-Encoding',
      { 'Content-Type': 'application/json', 'Content-Encoding': 'x-synthetic' },
      `{"token":"${SENTINEL}"}`,
    ],
  ];

  it.each(MALFORMED)('/confirm with %s is 400 INVALID_TOKEN', async (_l, headers, body) => {
    const h = await harness();
    const before = captured.length;
    const res = await h.call({ method: 'POST', path: CONFIRM, headers, body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(res.text).not.toContain(SENTINEL);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(h.acquires.confirm).toBe(1);
    expect(h.db.log).toEqual([]);
    expect(h.sess.calls).toEqual([]);
    const output = captured.slice(before).join('\n');
    expect(output).not.toContain(SENTINEL);
    expect(output).not.toMatch(/SyntaxError|Unexpected|too large|unsupported|\n\s+at /i);
  });

  it.each([
    [
      'a form-encoded body',
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      `token=${'A'.repeat(43)}`,
    ],
    ['text/plain', { 'Content-Type': 'text/plain' }, JSON.stringify({ token: 'A'.repeat(43) })],
  ])('/confirm with %s is 400 INVALID_TOKEN with no SQL', async (_l, headers, body) => {
    const h = await harness();
    const res = await h.call({ method: 'POST', path: CONFIRM, headers, body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(h.acquires.confirm).toBe(1);
    expect(h.db.log).toEqual([]);
  });

  it.each(MALFORMED)(
    '/request with %s is 400 INVALID_REQUEST before auth',
    async (_l, headers, body) => {
      const h = await harness();
      const before = captured.length;
      const res = await h.call({ method: 'POST', path: REQUEST, headers, body });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(INVALID_REQUEST_BODY);
      expect(res.text).not.toContain(SENTINEL);
      zeroEffects(h);
      expect(h.sess.calls).toEqual([]);
      expect(captured.slice(before).join('\n')).not.toContain(SENTINEL);
    }
  );

  it('each malformed /confirm uses one IP attempt; the 31st is 429', async () => {
    const h = await harness();
    for (let i = 0; i < 30; i += 1) {
      const res = await h.call({
        method: 'POST',
        path: CONFIRM,
        headers: { 'Content-Type': 'application/json' },
        body: '{bad',
      });
      expect(res.status).toBe(400);
    }
    const blocked = await h.call({
      method: 'POST',
      path: CONFIRM,
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('TOO_MANY_REQUESTS');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(h.acquires.confirm).toBe(31);
  });

  it('malformed JSON on POST /api/user/login keeps its pre-change status', async () => {
    // The pre-change stack (server.js at the base commit): parsers, static,
    // session, passport, then the user router. Errors reach Express's default
    // handler in both.
    const express = require('express');
    const legacy = express();
    legacy.use(express.json());
    legacy.use(express.urlencoded({ extended: true }));
    legacy.use('/api/user', EXISTING_ROUTERS[0][1]);
    const legacyServer = await listen(legacy);
    openServers.push(legacyServer);
    const h = await harness();
    const before = captured.length;
    const request = {
      method: 'POST',
      path: '/api/user/login',
      headers: { 'Content-Type': 'application/json' },
      body: '{"username":',
    };
    const old = await send(legacyServer.port, request);
    const now = await h.call(request);
    expect(now.status).toBe(old.status);
    expect(now.status).toBe(400);
    expect(now.headers['content-type']).toBe(old.headers['content-type']);
    expect(h.acquires).toEqual({ confirm: 0, request: 0 });
    // Express's default handler output for this unrelated path is not part
    // of the verification log checks below.
    captured.splice(before);
  });
});

// ===========================================================================
describe('client IP accounting (A-30, AC-25, AC-30)', () => {
  const malformed = (xff) => ({
    method: 'POST',
    path: CONFIRM,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff },
    body: '{bad',
  });
  const wellFormed = (xff) => ({
    method: 'POST',
    path: CONFIRM,
    headers: { 'X-Forwarded-For': xff },
    json: { token: 'not-a-token' },
  });

  it('production: malformed and parsed attempts share the rightmost-XFF budget', async () => {
    const h = await harness({ env: baseEnv({ NODE_ENV: 'production' }) });
    for (let i = 0; i < 15; i += 1) {
      expect((await h.call(malformed(`198.51.100.${i}, 203.0.113.9`))).status).toBe(400);
      expect((await h.call(wellFormed(`192.0.2.${i}, 203.0.113.9`))).status).toBe(400);
    }
    expect((await h.call(malformed('10.9.9.9, 203.0.113.9'))).status).toBe(429);
    expect((await h.call(wellFormed('10.8.8.8, 203.0.113.9'))).status).toBe(429);
    // A different rightmost address has its own full budget.
    expect((await h.call(malformed('198.51.100.1, 203.0.113.10'))).status).toBe(400);
    expect((await h.call(wellFormed('198.51.100.1, 203.0.113.10'))).status).toBe(400);
    expect(h.ev.internals.confirmLimiter.has('ip4:203.0.113.9')).toBe(true);
    expect(h.ev.internals.confirmLimiter.has('ip4:203.0.113.10')).toBe(true);
    expect(h.ev.internals.confirmLimiter.has('ip4:127.0.0.1')).toBe(false);
    expect(h.db.log).toEqual([]);
  });

  it('non-production: X-Forwarded-For is ignored and the socket address is the key', async () => {
    const h = await harness();
    for (let i = 0; i < 15; i += 1) {
      expect((await h.call(malformed(`198.51.100.${i}`))).status).toBe(400);
      expect((await h.call(wellFormed(`203.0.113.${i}`))).status).toBe(400);
    }
    expect((await h.call(malformed('203.0.113.200'))).status).toBe(429);
    expect((await h.call(wellFormed('203.0.113.201'))).status).toBe(429);
    expect(h.ev.internals.confirmLimiter.size()).toBe(1);
    expect(h.ev.internals.confirmLimiter.has('ip4:127.0.0.1')).toBe(true);
  });

  it('each router factory has exactly one /confirm limiter instance', () => {
    const ev = createEmailVerificationRouter({
      pool: createFakeDb().pool,
      sendEmail: vi.fn(),
      env: baseEnv(),
    });
    expect(ev.internals.confirmLimiter).toBe(ev.internals.confirmLimiter);
    const other = createEmailVerificationRouter({
      pool: createFakeDb().pool,
      sendEmail: vi.fn(),
      env: baseEnv(),
    });
    expect(other.internals.confirmLimiter).not.toBe(ev.internals.confirmLimiter);
  });
});

// ===========================================================================
describe('redemption and the session (REQ-8, AC-17)', () => {
  it('without a session: verifies, sets no cookie and never calls req.login', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    const token = await h.issue(1, cookie);
    h.sess.resetCounts();
    const res = await h.call({ method: 'POST', path: CONFIRM, json: { token } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'verified' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(h.pp.loginSpy).not.toHaveBeenCalled();
    expect(h.sess.store.set).not.toHaveBeenCalled();
    expect(h.db.state.users.get(1).email_verified_at).not.toBeNull();
    const again = await h.call({ method: 'POST', path: CONFIRM, json: { token } });
    expect(again.status).toBe(400);
    expect(again.body).toEqual(INVALID_TOKEN_BODY);
  });

  it("another user's session stays signed in as that user, with that user's row unchanged", async () => {
    const h = await harness();
    const cookie3 = await h.login(3);
    const token = await h.issue(3, cookie3);
    const cookie2 = await h.login(2);
    const user2Before = { ...h.db.state.users.get(2) };
    const sid = decodeURIComponent(cookie2.split('=')[1]).slice(2).split('.')[0];
    const sessionOf = () => {
      const { cookie, ...rest } = JSON.parse(h.sess.store.sessions[sid]);
      return { rest, cookie: { ...cookie, expires: undefined } };
    };
    const sessionBefore = sessionOf();
    expect(sessionBefore.rest).toEqual({ passport: { user: 2 } });
    h.sess.resetCounts();

    const res = await h.call({
      method: 'POST',
      path: CONFIRM,
      headers: { Cookie: cookie2 },
      json: { token },
    });
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(h.pp.loginSpy).not.toHaveBeenCalled();
    expect(h.sess.store.set).not.toHaveBeenCalled();
    // Only express-session's own touch (expiry refresh) may differ.
    expect(sessionOf()).toEqual(sessionBefore);
    expect(h.db.state.users.get(2)).toEqual(user2Before);
    expect(h.db.state.users.get(3).email_verified_at).not.toBeNull();

    const me = await h.call({ method: 'GET', path: '/api/user', headers: { Cookie: cookie2 } });
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(2);
  });
});

// ===========================================================================
// Remediation of the independent acceptance review (R3, R4, R6, R7). Each
// test signs a user in first, so a request that wrongly reached the session
// would show up in sess.calls and the store spies.
describe('signed-in requests rejected ahead of the session (R3, AC-16)', () => {
  const VALID_SHAPE = 'A'.repeat(43);

  it.each(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'flag on, %s with a signed-in cookie: 405 without session, passport or SQL',
    async (method) => {
      const h = await harness();
      const cookie = await h.login(1);
      h.sess.resetCounts();
      for (const target of [
        CONFIRM,
        REQUEST,
        `${CONFIRM}?token=${VALID_SHAPE}`,
        `${MOUNT}/Confirm`,
        `${MOUNT}/REQUEST/`,
      ]) {
        const res = await h.call({
          method,
          path: target,
          headers: { Cookie: cookie, 'X-Expected-User-Id': '1' },
        });
        expect(res.status, `${method} ${target}`).toBe(405);
        expect(res.headers.allow).toBe('POST');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(h.sess.calls).toEqual([]);
      expect(h.sess.storeCalls()).toBe(0);
      expect(h.pp.loginSpy).not.toHaveBeenCalled();
      zeroEffects(h);
    }
  );

  it.each([
    ['a wrong-length token', { json: { token: 'A'.repeat(42) } }],
    ['a non-canonical last character', { json: { token: `${'A'.repeat(42)}B` } }],
    ['a non-string token', { json: { token: 12345 } }],
    ['an array body', { json: [VALID_SHAPE] }],
    ['no token', { json: {} }],
    [
      'a form-encoded body',
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `token=${VALID_SHAPE}`,
      },
    ],
    [
      'text/plain',
      { headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ token: VALID_SHAPE }) },
    ],
  ])(
    'POST /confirm with %s and a signed-in cookie: 400 with one IP attempt, no session or SQL',
    async (_l, options) => {
      const h = await harness();
      const cookie = await h.login(1);
      h.sess.resetCounts();
      const headers = { ...(options.headers ?? {}), Cookie: cookie };
      const res = await h.call({ method: 'POST', path: CONFIRM, ...options, headers });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(INVALID_TOKEN_BODY);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(h.acquires).toEqual({ confirm: 1, request: 0 });
      expect(h.sess.calls).toEqual([]);
      expect(h.sess.storeCalls()).toBe(0);
      expect(h.db.log).toEqual([]);
      expect(h.db.counters.connects).toBe(0);
    }
  );

  it('a canonical unknown token reaches the session and SQL with exactly one IP attempt', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    h.sess.resetCounts();
    const res = await h.call({
      method: 'POST',
      path: CONFIRM,
      headers: { Cookie: cookie },
      json: { token: VALID_SHAPE },
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    // Counted once, in the gate; the router does not count it again.
    expect(h.acquires.confirm).toBe(1);
    expect(h.ev.internals.confirmLimiter.size()).toBe(1);
    expect(h.sess.calls).toEqual([CONFIRM]);
    expect(h.db.keys()).toEqual(['findToken']);
  });

  it('a valid token redeems with one IP attempt, and the budget is still 30', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    const token = await h.issue(1, cookie);
    const ok = await h.call({ method: 'POST', path: CONFIRM, json: { token } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ status: 'verified' });
    expect(h.acquires.confirm).toBe(1);
    for (let i = 0; i < 29; i += 1) {
      const res = await h.call({ method: 'POST', path: CONFIRM, json: { token: VALID_SHAPE } });
      expect(res.status).toBe(400);
    }
    const blocked = await h.call({ method: 'POST', path: CONFIRM, json: { token: VALID_SHAPE } });
    expect(blocked.status).toBe(429);
    expect(h.acquires.confirm).toBe(31);
  });

  it('429 from the IP limit on /confirm also happens ahead of the session', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    for (let i = 0; i < 30; i += 1) {
      await h.call({ method: 'POST', path: CONFIRM, json: { token: 'short' } });
    }
    h.sess.resetCounts();
    const res = await h.call({
      method: 'POST',
      path: CONFIRM,
      headers: { Cookie: cookie },
      json: { token: VALID_SHAPE },
    });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toMatch(/^[1-9]\d*$/);
    expect(h.sess.calls).toEqual([]);
    expect(h.sess.storeCalls()).toBe(0);
    expect(h.db.log).toEqual([]);
  });
});

// ===========================================================================
describe('parser failures and route spelling (R4, A-25, AC-23, AC-30)', () => {
  // The extended urlencoded parser's depth limit (32): an installed
  // body-parser error (querystring.parse.rangeError) that A-25's list missed.
  const DEEP_FORM = `a${'[b]'.repeat(40)}=${SENTINEL}`;
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

  it('a urlencoded depth error on /confirm is 400 INVALID_TOKEN with one IP attempt', async () => {
    const h = await harness();
    const before = captured.length;
    const res = await h.call({ method: 'POST', path: CONFIRM, headers: FORM, body: DEEP_FORM });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_TOKEN_BODY);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(h.acquires).toEqual({ confirm: 1, request: 0 });
    expect(h.ev.internals.confirmLimiter.size()).toBe(1);
    expect(h.sess.calls).toEqual([]);
    expect(h.db.log).toEqual([]);
    const output = captured.slice(before).join('\n');
    expect(output).toBe('[email-verification] {"route":"confirm","outcome":"body_rejected"}');
  });

  it('a urlencoded depth error on /request is 400 INVALID_REQUEST with no limiter use', async () => {
    const h = await harness();
    const before = captured.length;
    const res = await h.call({ method: 'POST', path: REQUEST, headers: FORM, body: DEEP_FORM });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_REQUEST_BODY);
    zeroEffects(h);
    expect(h.sess.calls).toEqual([]);
    expect(captured.slice(before).join('\n')).not.toMatch(/depth|RangeError|SENTINEL|\n\s+at /);
  });

  it.each([`${MOUNT}/Confirm`, `${MOUNT}/CONFIRM/`, `${MOUNT}/confirm/`])(
    'malformed JSON on %s is 400 INVALID_TOKEN with one IP attempt, like /confirm',
    async (target) => {
      const h = await harness();
      const res = await h.call({
        method: 'POST',
        path: target,
        headers: { 'Content-Type': 'application/json' },
        body: `{"token":"${SENTINEL}`,
      });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(INVALID_TOKEN_BODY);
      expect(h.acquires.confirm).toBe(1);
      expect(h.sess.calls).toEqual([]);
      expect(h.db.log).toEqual([]);
    }
  );

  it('malformed JSON on /Request is 400 INVALID_REQUEST before auth', async () => {
    const h = await harness();
    const res = await h.call({
      method: 'POST',
      path: `${MOUNT}/Request`,
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_REQUEST_BODY);
    zeroEffects(h);
  });

  it('mixed-case malformed and well-formed /confirm attempts share one budget', async () => {
    const h = await harness();
    for (let i = 0; i < 15; i += 1) {
      const res = await h.call({
        method: 'POST',
        path: `${MOUNT}/Confirm`,
        headers: { 'Content-Type': 'application/json' },
        body: '{bad',
      });
      expect(res.status).toBe(400);
    }
    for (let i = 0; i < 15; i += 1) {
      const res = await h.call({ method: 'POST', path: CONFIRM, json: { token: 'short' } });
      expect(res.status).toBe(400);
    }
    for (const target of [`${MOUNT}/CONFIRM`, CONFIRM]) {
      const res = await h.call({ method: 'POST', path: target, json: { token: 'short' } });
      expect(res.status, target).toBe(429);
    }
    expect(h.acquires.confirm).toBe(32);
  });

  it.each([
    [
      '/request',
      REQUEST,
      (cookie) => ({ headers: { Cookie: cookie, 'X-Expected-User-Id': '1' }, json: {} }),
    ],
    [
      '/confirm',
      CONFIRM,
      (cookie) => ({ headers: { Cookie: cookie }, json: { token: 'A'.repeat(43) } }),
    ],
  ])(
    'a session store failure on %s is the JSON 500 with both headers and a redacted log',
    async (_l, target, options) => {
      const h = await harness();
      const cookie = await h.login(1);
      const failure = Object.assign(new Error(`store down ${SENTINEL}`), { code: '57P01' });
      h.sess.store.get.mockImplementationOnce((sid, callback) => callback(failure));
      const before = captured.length;
      const res = await h.call({ method: 'POST', path: target, ...options(cookie) });
      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(res.body).toEqual({ code: 'SERVER_ERROR', message: 'Something went wrong' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(h.db.log).toEqual([]);
      const output = captured.slice(before);
      expect(output).toEqual([
        '[email-verification] request failed (code=57P01, constraint=unknown)',
        `[email-verification] {"route":"${target.slice(target.lastIndexOf('/') + 1)}","outcome":"server_error"}`,
      ]);
      expect(output.join('\n')).not.toContain(SENTINEL);
    }
  );

  it('a session failure on an unrelated path still reaches Express as before', async () => {
    const h = await harness();
    const cookie = await h.login(1);
    h.sess.store.get.mockImplementationOnce((sid, callback) =>
      callback(Object.assign(new Error('synthetic store failure'), { code: '57P01' }))
    );
    const before = captured.length;
    const res = await h.call({ method: 'GET', path: '/api/user', headers: { Cookie: cookie } });
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    // Express's default handler output for this unrelated path is not part
    // of the verification log checks.
    captured.splice(before);
  });
});

// ===========================================================================
describe('the 401 contract on /request (R6, REQ-9)', () => {
  it('signed out: 401 {code, message} as JSON, with both headers and no side effects', async () => {
    const h = await harness();
    const res = await h.call({
      method: 'POST',
      path: REQUEST,
      headers: { 'X-Expected-User-Id': '1' },
      json: {},
    });
    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual({ code: 'UNAUTHENTICATED', message: 'Sign in to continue' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    zeroEffects(h);
  });
});

// ===========================================================================
describe('captured output (REQ-13, AC-14, AC-23)', () => {
  afterAll(() => {
    captured.length = 0;
  });

  it('holds no token, hash, URL, recipient, message content, sentinel or stack', async () => {
    // One more full flow, so this check never runs on an empty list.
    const h = await harness();
    const cookie = await h.login(4);
    const token = await h.issue(4, cookie);
    expect((await h.call({ method: 'POST', path: CONFIRM, json: { token } })).status).toBe(200);

    expect(issuedSecrets.length).toBeGreaterThan(9);
    const output = captured.join('\n');
    expect(output).toContain('[email-verification]');
    for (const secret of issuedSecrets) {
      for (const line of String(secret)
        .split('\n')
        .filter((l) => l.trim().length > 8)) {
        expect(output).not.toContain(line);
      }
    }
    for (const id of [1, 2, 3, 4]) expect(output).not.toContain(addressFor(id));
    expect(output).not.toContain(SENTINEL);
    expect(output).not.toMatch(/verify-email|#token=|\n\s+at |Error:|"token"/);
    // Every verification line is exactly the route/outcome shape, or
    // logDbError's code/constraint shape (REQ-13).
    for (const line of output.split('\n').filter((l) => l.includes('[email-verification]'))) {
      expect(line.trim()).toMatch(
        /^\[email-verification\] (\{"route":"(request|confirm)","outcome":"[a-z_]+"\}|[a-z ]+ \(code=[A-Za-z0-9_]+, constraint=[A-Za-z0-9_]+\))$/
      );
    }
    expect(Buffer.byteLength(output)).toBeGreaterThan(0);
  });
});

// ===========================================================================
describe('F42 effective-flag probe contract (scripts/email-verification-flag-state.sh probe)', () => {
  // The owner's post-deploy probe sends a credential-free GET to the request
  // path and reads the gate's answer. Pin that answer, and that it touches
  // nothing, for every way the variable can be set.
  const unset = (() => {
    const env = baseEnv();
    delete env.EMAIL_VERIFICATION_ENABLED;
    return env;
  })();
  it.each([
    ['unset', unset, 404],
    ['false', baseEnv({ EMAIL_VERIFICATION_ENABLED: 'false' }), 404],
    ['TRUE', baseEnv({ EMAIL_VERIFICATION_ENABLED: 'TRUE' }), 404],
    ['1', baseEnv({ EMAIL_VERIFICATION_ENABLED: '1' }), 404],
    ['true', baseEnv({ EMAIL_VERIFICATION_ENABLED: 'true' }), 405],
  ])('flag %s: GET %s is answered by the gate alone', async (_n, env, status) => {
    const h = await harness({ env });
    const res = await h.call({ method: 'GET', path: REQUEST });
    expect(res.status).toBe(status);
    if (status === 404) {
      expect(res.body).toEqual(NOT_FOUND_BODY);
      expect(res.headers.allow).toBeUndefined();
    } else {
      expect(res.headers.allow).toBe('POST');
    }
    zeroEffects(h);
    expect(h.sess.calls).toEqual([]);
    expect(h.sess.storeCalls()).toBe(0);
  });
});
