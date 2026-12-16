/* global Buffer, console, process, setTimeout */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// WW-02B.2 real-PostgreSQL tests (REQ-18, AC-3 to AC-6, AC-9 to AC-11, AC-27).
//
// They run only against the owner's disposable synthetic database, named by
// WW_PG_TEST_DATABASE_URL, and only with WW_PG_TESTS=required (CMD-PG). Then
// a missing or rejected URL fails this file at load time instead of skipping.
// The guard in helpers/pg-synthetic.mjs validates the URL before connecting,
// checks the connected database's identity and disposable marker before any
// change, works only in a new random schema and drops only that schema.
// DATABASE_URL and .env are never read. No email is sent: sendEmail is a fake
// and the transport throws.
//
// Races are sequenced deterministically: a test client holds the user row
// lock, each contender is started in turn and the test waits (polling
// pg_blocking_pids) until it is blocked, then the lock is released.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { listen, send } from './helpers/http.mjs';
import { loadSyntheticPgConfig, openSyntheticPg } from './helpers/pg-synthetic.mjs';

if (process.env.DATABASE_URL !== undefined) {
  throw new Error('email-verification.pg.test.mjs refuses to run with DATABASE_URL set');
}

// Throws here, at load time, when WW_PG_TESTS=required and the URL is
// missing or rejected.
const pgConfig = loadSyntheticPgConfig(process.env);

const require = createRequire(import.meta.url);

// The application's own pool is never used: only the guarded test pool.
const appPool = require('../modules/pool.js');
appPool.query = () => {
  throw new Error('the application pool must never run in these tests');
};
appPool.connect = () => {
  throw new Error('the application pool must never run in these tests');
};

const express = require('express');
const verification = require('../modules/email-verification.js');
const { normalizeAddress } = require('../email/emailService.js');
const { createEmailVerificationRouter } = require('../routes/email-verification.router.js');

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readMigration = (name) => fs.readFileSync(path.join(REPO_DIR, 'migrations', name), 'utf8');
const MIGRATION_004 = readMigration('004_user_email_profile.sql');
const MIGRATION_005 = readMigration('005_email_verification.sql');
const ROLLBACK_005 = readMigration('005_email_verification.rollback.sql');
const REFERENCE_SCHEMA = fs.readFileSync(path.join(REPO_DIR, 'database.sql'), 'utf8');

const MOUNT = '/api/user/email-verification';
const APP_ORIGIN = 'http://localhost:5173';
const INVALID_TOKEN_BODY = {
  code: 'INVALID_TOKEN',
  message: 'This verification link is invalid or has expired',
};

// A minimal schema as it was before migration 004.
const PRE_004_SCHEMA = `
CREATE TABLE "user" (
  id serial PRIMARY KEY,
  username varchar(255) NOT NULL UNIQUE,
  password varchar(255) NOT NULL,
  first_name varchar(255),
  last_name varchar(255),
  email varchar(255),
  admin boolean NOT NULL DEFAULT false
);
CREATE TABLE trips (
  trip_id serial PRIMARY KEY,
  user_id integer REFERENCES "user"(id),
  trip_name varchar(255) NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  collaborator integer REFERENCES "user"(id)
);
CREATE TABLE collaborators (
  id serial PRIMARY KEY,
  trip_id int NOT NULL REFERENCES trips(trip_id),
  user_id int NOT NULL REFERENCES "user"(id),
  role varchar(50) DEFAULT 'viewer'
);`;

// Every scenario this file must execute. The last test checks them all ran.
const PLANNED = [
  'migration-without-004',
  'migration-apply',
  'migration-rerun',
  'migration-rollback',
  'token-storage',
  'redeem-once',
  'identical-invalid-bodies',
  'replacement',
  'email-change-invalidates',
  'user-delete-cascade',
  'limit-cooldown',
  'limit-hourly',
  'limit-microseconds',
  'limit-old-rows',
  'limit-shared',
  'compensation',
  'race-redemptions',
  'race-issuances',
  'race-issue-vs-redeem',
  'race-issue-vs-email',
  'race-redeem-vs-email',
  'race-compensation-vs-issue',
  'race-delete-vs-issue',
  'race-delete-vs-redeem',
  'atomic-update-failure',
  'sweep-bounds',
  'sweep-skip-locked',
  'sweep-concurrent',
  'reference-schema-init',
  'no-deadlocks',
];
const ran = new Set();

describe.skipIf(!pgConfig.enabled)('email verification on real PostgreSQL', () => {
  let db;
  let pool;
  let userSeq = 0;
  const errors = [];

  beforeAll(async () => {
    db = await openSyntheticPg(pgConfig.config);
    pool = db.pool;
  }, 60000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60000);

  // Console output during the router flows, for the no-secrets check.
  const logLines = [];
  beforeEach(() => {
    for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        logLines.push(args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' '));
      });
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // --- helpers ---------------------------------------------------------------
  const q = (text, params) => pool.query(text, params);
  const one = async (text, params) => (await q(text, params)).rows[0];

  const runScript = async (sql) => {
    const client = await pool.connect();
    try {
      await client.query(sql);
      return { ok: true };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Not in a transaction.
      }
      return { ok: false, error };
    } finally {
      client.release();
    }
  };

  const createUser = async (email = undefined) => {
    userSeq += 1;
    const address = email === undefined ? `synthetic.pg${userSeq}@example.test` : email;
    const row = await one(
      'INSERT INTO "user" (username, password, email) VALUES ($1, $2, $3) RETURNING id',
      [`synthetic_pg_${userSeq}`, 'synthetic-hash', address]
    );
    return { id: row.id, email: address };
  };

  const issue = (userId) =>
    verification.beginIssuance(pool, userId, { normalizeRecipient: normalizeAddress });
  const redeem = (token) => verification.redeemToken(pool, token);
  const sha256 = (token) => createHash('sha256').update(token, 'ascii').digest();
  const backdateRequests = (userId, seconds = 61) =>
    q(
      `UPDATE email_verification_requests SET requested_at = requested_at - make_interval(secs => $2)
       WHERE user_id = $1`,
      [userId, seconds]
    );
  const tokenRows = (userId) =>
    q('SELECT * FROM email_verification_tokens WHERE user_id = $1', [userId]).then((r) => r.rows);
  const requestCount = (userId) =>
    one('SELECT count(*)::int AS n FROM email_verification_requests WHERE user_id = $1', [
      userId,
    ]).then((r) => r.n);
  const userRow = (userId) => one('SELECT * FROM "user" WHERE id = $1', [userId]);

  const settle = (promise) =>
    promise.then(
      (value) => ({ ok: true, value }),
      (error) => {
        errors.push(error);
        return { ok: false, error };
      }
    );

  const waitingBackends = async () =>
    (
      await one(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`
      )
    ).n;

  const waitForWaiters = async (n) => {
    for (let i = 0; i < 2000; i += 1) {
      if ((await waitingBackends()) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${n} blocked backends`);
  };

  // Holds the user row lock, starts each contender in order (each one is
  // blocked before the next starts), then releases the lock.
  const race = async (userId, contenders) => {
    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE', [userId]);
    const results = [];
    try {
      for (let i = 0; i < contenders.length; i += 1) {
        results.push(settle(contenders[i]()));
        await waitForWaiters(i + 1);
      }
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    return Promise.all(results);
  };

  const changeEmail = (userId, email) =>
    q('UPDATE "user" SET email = $2 WHERE id = $1', [userId, email]);
  const deleteUser = (userId) => q('DELETE FROM "user" WHERE id = $1', [userId]);

  // A router on the guarded test pool, with a fake sendEmail.
  const openRouter = async ({ sendResult = { ok: true, accepted: true, id: 'msg_pg' } } = {}) => {
    const sent = [];
    const sendEmail = vi.fn(async (message) => {
      sent.push(message);
      return typeof sendResult === 'function' ? sendResult() : sendResult;
    });
    const transport = vi.fn(() => {
      throw new Error('the injected transport must never be called');
    });
    const env = {
      NODE_ENV: 'development',
      EMAIL_VERIFICATION_ENABLED: 'true',
      APP_ORIGIN,
      EMAIL_DELIVERY: 'resend',
      RESEND_API_KEY: 're_synthetic_pg_key_0001',
      EMAIL_FROM: 'WanderWise <notify@example.test>',
      EMAIL_DEV_ALLOWED_RECIPIENTS: 'unused@example.test',
    };
    const ev = createEmailVerificationRouter({ pool, sendEmail, env, transport });
    vi.spyOn(verification, 'sweepExpired').mockImplementation(async () => {});
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(MOUNT, ev.bodyErrorHandler);
    app.use(MOUNT, ev.disabledGate);
    app.use((req, res, next) => {
      const id = req.get('x-test-user');
      req.user = id ? { id: Number(id) } : undefined;
      req.isAuthenticated = () => req.user !== undefined;
      next();
    });
    app.use(MOUNT, ev.router);
    const server = await listen(app);
    const call = (options) => send(server.port, options);
    return {
      sent,
      sendEmail,
      transport,
      close: () => server.close(),
      request: (userId) =>
        call({
          method: 'POST',
          path: `${MOUNT}/request`,
          headers: { 'x-test-user': String(userId), 'X-Expected-User-Id': String(userId) },
          json: {},
        }),
      confirm: (token) => call({ method: 'POST', path: `${MOUNT}/confirm`, json: { token } }),
      tokenOf: (message) => message.text.match(/#token=([A-Za-z0-9_-]{43})/)[1],
    };
  };

  // --- catalog and data snapshots ---------------------------------------------
  const catalog = async () => {
    const rows = await q(`
      SELECT 'class' AS kind, c.relname || ':' || c.relkind::text || ':' || coalesce(c.relacl::text, '') AS item
        FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace
      UNION ALL
      SELECT 'constraint', conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid)
        FROM pg_constraint WHERE connamespace = current_schema()::regnamespace
      UNION ALL
      SELECT 'index', indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = current_schema()
      UNION ALL
      SELECT 'trigger', tgname || ':' || pg_get_triggerdef(t.oid)
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal
      UNION ALL
      SELECT 'function', proname || ':' || md5(prosrc)
        FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
      ORDER BY 1, 2`);
    return rows.rows.map((r) => `${r.kind} ${r.item}`);
  };
  const data = async () => ({
    users: (await q('SELECT * FROM "user" ORDER BY id')).rows,
    trips: (await q('SELECT * FROM trips ORDER BY trip_id')).rows,
    collaborators: (await q('SELECT * FROM collaborators ORDER BY id')).rows,
  });
  const has005 = async () =>
    one(`SELECT
      to_regclass('email_verification_tokens') IS NOT NULL AS tokens,
      to_regclass('email_verification_requests') IS NOT NULL AS requests,
      EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'user_email_change_clears_verification_tokens'
              AND tgrelid = to_regclass('"user"')) AS trigger,
      EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'email_verification_tokens_clear_on_email_change'
              AND pronamespace = current_schema()::regnamespace) AS function`);

  // ===========================================================================
  // Migration 005 (AC-3)
  // ===========================================================================
  it('the guard confirmed the synthetic identity and works in its own schema', async () => {
    expect(db.schema).toMatch(/^ww_t_[0-9a-f]{16}$/);
    expect((await one('SELECT current_schema() AS s')).s).toBe(db.schema);
    expect((await one('SELECT current_database() AS d')).d).toBe(pgConfig.config.database);
  });

  it('005 without 004 fails with a clear error and changes nothing', async () => {
    expect((await runScript(PRE_004_SCHEMA)).ok).toBe(true);
    await q(`INSERT INTO "user" (username, password, email) VALUES
      ('synthetic_seed_a', 'x', 'seed.a@example.test'),
      ('synthetic_seed_b', 'x', 'seed.b@example.test'),
      ('synthetic_seed_c', 'x', NULL)`);
    await q(`INSERT INTO trips (user_id, trip_name, start_date, end_date)
      SELECT id, 'Synthetic trip', DATE '2026-01-01', DATE '2026-01-05' FROM "user"
      WHERE username = 'synthetic_seed_a'`);
    await q(`INSERT INTO collaborators (trip_id, user_id, role)
      SELECT t.trip_id, u.id, 'editor' FROM trips t, "user" u WHERE u.username = 'synthetic_seed_b'`);
    const catalogBefore = await catalog();
    const dataBefore = await data();

    const result = await runScript(MIGRATION_005);
    expect(result.ok).toBe(false);
    expect(result.error.message).toMatch(/migration 004 is missing/);
    expect(await catalog()).toEqual(catalogBefore);
    expect(await data()).toEqual(dataBefore);
    expect(await has005()).toEqual({
      tokens: false,
      requests: false,
      trigger: false,
      function: false,
    });
    ran.add('migration-without-004');
  });

  let dataAfter004;
  it('004 then 005 commits, creates every object and leaves data unchanged', async () => {
    expect((await runScript(MIGRATION_004)).ok).toBe(true);
    // A verified account, to show 005 keeps email_verified_at values.
    await q(`UPDATE "user" SET email_verified_at = now() WHERE username = 'synthetic_seed_a'`);
    dataAfter004 = await data();
    const trigger004 = (
      await q(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger
               WHERE tgname = 'user_email_change_clears_verification'`)
    ).rows;
    const checks004 = (
      await q(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint
               WHERE conrelid = '"user"'::regclass AND contype = 'c' ORDER BY conname`)
    ).rows;

    const result = await runScript(MIGRATION_005);
    expect(result.error).toBeUndefined();
    expect(await has005()).toEqual({ tokens: true, requests: true, trigger: true, function: true });
    expect(await data()).toEqual(dataAfter004);
    expect(
      (
        await q(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger
                 WHERE tgname = 'user_email_change_clears_verification'`)
      ).rows
    ).toEqual(trigger004);
    expect(
      (
        await q(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint
                 WHERE conrelid = '"user"'::regclass AND contype = 'c' ORDER BY conname`)
      ).rows
    ).toEqual(checks004);

    const columns = (
      await q(`SELECT table_name, column_name, data_type, is_nullable, character_maximum_length,
                      column_default
               FROM information_schema.columns
               WHERE table_schema = current_schema()
                 AND table_name IN ('email_verification_tokens', 'email_verification_requests')
               ORDER BY table_name, ordinal_position`)
    ).rows.map((c) => `${c.table_name}.${c.column_name}:${c.data_type}:${c.is_nullable}`);
    expect(columns).toEqual([
      'email_verification_requests.id:bigint:NO',
      'email_verification_requests.user_id:integer:NO',
      'email_verification_requests.requested_at:timestamp with time zone:NO',
      'email_verification_tokens.user_id:integer:NO',
      'email_verification_tokens.token_hash:bytea:NO',
      'email_verification_tokens.email:character varying:NO',
      'email_verification_tokens.created_at:timestamp with time zone:NO',
      'email_verification_tokens.expires_at:timestamp with time zone:NO',
    ]);
    const constraints = (
      await q(`SELECT conrelid::regclass::text AS t, contype, pg_get_constraintdef(oid) AS d,
                      confdeltype
               FROM pg_constraint
               WHERE conrelid IN ('email_verification_tokens'::regclass,
                                  'email_verification_requests'::regclass)
               ORDER BY 1, 2, 3`)
    ).rows;
    const defs = constraints.map((c) => `${c.t}:${c.contype}:${c.d}`);
    expect(defs).toContain('email_verification_tokens:p:PRIMARY KEY (user_id)');
    expect(defs).toContain('email_verification_requests:p:PRIMARY KEY (id)');
    expect(defs).toContain('email_verification_tokens:c:CHECK ((octet_length(token_hash) = 32))');
    expect(defs).toContain(
      "email_verification_tokens:c:CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:30:00'::interval))))"
    );
    const fks = constraints.filter((c) => c.contype === 'f');
    expect(fks).toHaveLength(2);
    for (const fk of fks) {
      expect(fk.d).toBe('FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE');
      expect(fk.confdeltype).toBe('c');
    }
    const indexes = (
      await q(`SELECT indexname, indexdef FROM pg_indexes
               WHERE tablename IN ('email_verification_tokens', 'email_verification_requests')
               ORDER BY indexname`)
    ).rows.map((r) => r.indexdef.replace(/ ON \S+\./, ' ON '));
    expect(indexes).toEqual([
      'CREATE UNIQUE INDEX email_verification_requests_pkey ON email_verification_requests USING btree (id)',
      'CREATE INDEX email_verification_requests_requested_at_idx ON email_verification_requests USING btree (requested_at)',
      'CREATE INDEX email_verification_requests_user_id_requested_at_idx ON email_verification_requests USING btree (user_id, requested_at)',
      'CREATE INDEX email_verification_tokens_expires_at_idx ON email_verification_tokens USING btree (expires_at)',
      'CREATE UNIQUE INDEX email_verification_tokens_pkey ON email_verification_tokens USING btree (user_id)',
      'CREATE UNIQUE INDEX email_verification_tokens_token_hash_key ON email_verification_tokens USING btree (token_hash)',
    ]);
    const trigger = await one(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger
                               WHERE tgname = 'user_email_change_clears_verification_tokens'`);
    expect(trigger.d).toMatch(/AFTER UPDATE OF email ON \S*"?user"? FOR EACH ROW/);
    // varchar columns are shown with ::text casts.
    expect(trigger.d).toContain('WHEN (((old.email)::text IS DISTINCT FROM (new.email)::text))');
    expect(trigger.d).toContain(
      'EXECUTE FUNCTION email_verification_tokens_clear_on_email_change()'
    );

    // PUBLIC (grantee 0) has no privilege on either table or the sequence.
    const publicGrants = (
      await q(`SELECT c.relname, c.relacl IS NOT NULL AS explicit,
                      (SELECT count(*)::int FROM aclexplode(coalesce(c.relacl,
                         acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner))) a
                       WHERE a.grantee = 0) AS public_grants
               FROM pg_class c
               WHERE c.relnamespace = current_schema()::regnamespace
                 AND c.relname IN ('email_verification_tokens', 'email_verification_requests',
                                   'email_verification_requests_id_seq')
               ORDER BY 1`)
    ).rows;
    expect(publicGrants).toHaveLength(3);
    for (const row of publicGrants) {
      expect(row.public_grants).toBe(0);
      expect(row.explicit).toBe(true);
    }
    ran.add('migration-apply');
  });

  it('a second run of 005 changes nothing', async () => {
    const catalogBefore = await catalog();
    const result = await runScript(MIGRATION_005);
    expect(result.error).toBeUndefined();
    expect(await catalog()).toEqual(catalogBefore);
    expect(await data()).toEqual(dataAfter004);
    ran.add('migration-rerun');
  });

  it('the rollback script removes only the 005 objects, with no user data loss', async () => {
    const seeded = await createUser();
    const before = await data();
    const catalogBefore = (await catalog()).filter(
      (item) => !/email_verification|clears_verification_tokens/.test(item)
    );
    await issue(seeded.id);

    const result = await runScript(ROLLBACK_005);
    expect(result.error).toBeUndefined();
    expect(await has005()).toEqual({
      tokens: false,
      requests: false,
      trigger: false,
      function: false,
    });
    expect(await data()).toEqual(before);
    expect(await catalog()).toEqual(catalogBefore);
    expect(
      await one(`SELECT count(*)::int AS n FROM pg_trigger
                 WHERE tgname = 'user_email_change_clears_verification'`)
    ).toEqual({ n: 1 });

    // Re-apply for the remaining scenarios.
    expect((await runScript(MIGRATION_005)).error).toBeUndefined();
    expect(await has005()).toEqual({ tokens: true, requests: true, trigger: true, function: true });
    ran.add('migration-rollback');
  });

  // ===========================================================================
  // Tokens and redemption (AC-4, AC-5, AC-6, AC-9)
  // ===========================================================================
  it('stores only the 32-byte hash of the emailed token, with a 30-minute expiry', async () => {
    const router = await openRouter();
    try {
      const user = await createUser();
      const linesBefore = logLines.length;
      const res = await router.request(user.id);
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'accepted', expiresInMinutes: 30 });
      const message = router.sent[0];
      expect(message.to).toBe(user.email);
      const token = router.tokenOf(message);
      expect(token).toHaveLength(43);
      expect(verification.isCanonicalToken(token)).toBe(true);
      const url = `${APP_ORIGIN}/verify-email#token=${token}`;
      expect(message.text).toContain(url);

      const rows = await tokenRows(user.id);
      expect(rows).toHaveLength(1);
      expect(Buffer.isBuffer(rows[0].token_hash)).toBe(true);
      expect(rows[0].token_hash.length).toBe(32);
      expect(rows[0].token_hash.equals(sha256(token))).toBe(true);
      expect(rows[0].email).toBe(user.email);
      const ttl = await one(
        `SELECT expires_at - created_at = interval '30 minutes' AS exact
         FROM email_verification_tokens WHERE user_id = $1`,
        [user.id]
      );
      expect(ttl.exact).toBe(true);
      expect(await requestCount(user.id)).toBe(1);

      // The raw token and the URL are in no table of the schema.
      const tables = (
        await q(`SELECT table_name FROM information_schema.tables
                 WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`)
      ).rows.map((r) => r.table_name);
      expect(tables).toContain('email_verification_tokens');
      for (const table of tables) {
        const hit = await one(
          `SELECT count(*)::int AS n FROM "${table}" t
           WHERE position($1 in row_to_json(t)::text) > 0 OR position($2 in row_to_json(t)::text) > 0`,
          [token, url]
        );
        expect(hit.n, table).toBe(0);
      }
      // And in no log line, nor is its hash.
      const hash = sha256(token);
      const output = logLines.slice(linesBefore).join('\n');
      for (const secret of [
        token,
        url,
        hash.toString('hex'),
        hash.toString('base64'),
        hash.toString('base64url'),
        user.email,
      ]) {
        expect(output).not.toContain(secret);
      }
      ran.add('token-storage');
    } finally {
      await router.close();
    }
  });

  it('a valid token verifies once; reuse is 400', async () => {
    const router = await openRouter();
    try {
      const user = await createUser();
      expect((await router.request(user.id)).status).toBe(202);
      const token = router.tokenOf(router.sent[0]);
      const first = await router.confirm(token);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ status: 'verified' });
      expect((await userRow(user.id)).email_verified_at).toBeInstanceOf(Date);
      expect(await tokenRows(user.id)).toEqual([]);
      const second = await router.confirm(token);
      expect(second.status).toBe(400);
      expect(second.body).toEqual(INVALID_TOKEN_BODY);
      // Already verified: no new token, no slot.
      await backdateRequests(user.id);
      const again = await router.request(user.id);
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ status: 'already_verified' });
      expect(await requestCount(user.id)).toBe(1);
      ran.add('redeem-once');
    } finally {
      await router.close();
    }
  });

  it('expired, unknown, replaced, invalidated and malformed tokens get the identical 400', async () => {
    const router = await openRouter();
    try {
      const bodies = [];
      const expect400 = async (token) => {
        const res = await router.confirm(token);
        expect(res.status).toBe(400);
        bodies.push(res.text);
      };

      // Expired: the row is moved 31 minutes into the past, then spent.
      const expired = await createUser();
      await router.request(expired.id);
      const expiredToken = router.tokenOf(router.sent.at(-1));
      await q(
        `UPDATE email_verification_tokens
         SET created_at = created_at - interval '31 minutes',
             expires_at = expires_at - interval '31 minutes'
         WHERE user_id = $1`,
        [expired.id]
      );
      await expect400(expiredToken);
      expect(await tokenRows(expired.id)).toEqual([]);
      expect((await userRow(expired.id)).email_verified_at).toBeNull();

      // Unknown.
      await expect400(Buffer.alloc(32, 7).toString('base64url'));

      // Replaced.
      const replaced = await createUser();
      await router.request(replaced.id);
      const oldToken = router.tokenOf(router.sent.at(-1));
      await backdateRequests(replaced.id);
      await router.request(replaced.id);
      await expect400(oldToken);

      // Invalidated by an email change.
      const changed = await createUser();
      await router.request(changed.id);
      const changedToken = router.tokenOf(router.sent.at(-1));
      await changeEmail(changed.id, `changed.${changed.id}@example.test`);
      await expect400(changedToken);

      // Malformed: no SQL is needed to reject these.
      for (const bad of [
        'short',
        `${oldToken}=`,
        `${oldToken.slice(0, 42)}B`,
        `${oldToken.slice(0, 42)}+`,
        42,
        [oldToken],
        null,
      ]) {
        await expect400(bad);
      }
      expect(new Set(bodies).size).toBe(1);
      expect(JSON.parse(bodies[0])).toEqual(INVALID_TOKEN_BODY);
      ran.add('identical-invalid-bodies');
    } finally {
      await router.close();
    }
  });

  it('a replacement leaves exactly one row and only the new token redeems (AC-6)', async () => {
    const user = await createUser();
    const first = await issue(user.id);
    await backdateRequests(user.id);
    const second = await issue(user.id);
    expect(first.outcome).toBe('issued');
    expect(second.outcome).toBe('issued');
    const rows = await tokenRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash.equals(second.tokenHash)).toBe(true);
    expect(await redeem(first.token)).toEqual({ outcome: 'invalid' });
    expect(await redeem(second.token)).toEqual({ outcome: 'verified' });
    ran.add('replacement');
  });

  it('changing, removing or changing-and-restoring the email deletes the token (AC-9)', async () => {
    for (const change of ['change', 'remove', 'away-and-back']) {
      const user = await createUser();
      const issued = await issue(user.id);
      if (change === 'change') await changeEmail(user.id, `new.${user.id}@example.test`);
      if (change === 'remove') await changeEmail(user.id, null);
      if (change === 'away-and-back') {
        await changeEmail(user.id, `away.${user.id}@example.test`);
        await changeEmail(user.id, user.email);
      }
      expect(await tokenRows(user.id), change).toEqual([]);
      expect(await redeem(issued.token), change).toEqual({ outcome: 'invalid' });
      expect((await userRow(user.id)).email_verified_at, change).toBeNull();
    }
    // An UPDATE that leaves email unchanged keeps the token.
    const kept = await createUser();
    await issue(kept.id);
    await q('UPDATE "user" SET first_name = $2, email = email WHERE id = $1', [kept.id, 'Synth']);
    expect(await tokenRows(kept.id)).toHaveLength(1);
    ran.add('email-change-invalidates');
  });

  it('deleting the user deletes their token and request rows (AC-9)', async () => {
    const user = await createUser();
    await issue(user.id);
    expect(await requestCount(user.id)).toBe(1);
    await deleteUser(user.id);
    expect(await tokenRows(user.id)).toEqual([]);
    expect(await requestCount(user.id)).toBe(0);
    ran.add('user-delete-cascade');
  });

  // ===========================================================================
  // Database limits (AC-11)
  // ===========================================================================
  const insertRequestAgo = (userId, interval) =>
    q(
      `INSERT INTO email_verification_requests (user_id, requested_at)
       VALUES ($1, clock_timestamp() - $2::interval)`,
      [userId, interval]
    );

  it('cooldown: under 60 seconds is 429 with Retry-After 1..60 and writes nothing', async () => {
    const cooling = await createUser();
    await insertRequestAgo(cooling.id, '59.5 seconds');
    const refused = await issue(cooling.id);
    expect(refused.outcome).toBe('rate_limited');
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(await requestCount(cooling.id)).toBe(1);
    expect(await tokenRows(cooling.id)).toEqual([]);

    const recent = await createUser();
    await insertRequestAgo(recent.id, '1 second');
    const wait = await issue(recent.id);
    expect(wait.outcome).toBe('rate_limited');
    expect(wait.retryAfterSeconds).toBeGreaterThanOrEqual(58);
    expect(wait.retryAfterSeconds).toBeLessThanOrEqual(60);

    const cooled = await createUser();
    await insertRequestAgo(cooled.id, '60.5 seconds');
    expect((await issue(cooled.id)).outcome).toBe('issued');
    expect(await requestCount(cooled.id)).toBe(2);
    ran.add('limit-cooldown');
  });

  it('hourly: the 6th request in the hour is 429, Retry-After from the oldest row', async () => {
    const user = await createUser();
    for (const minutes of [50, 40, 30, 20, 10])
      await insertRequestAgo(user.id, `${minutes} minutes`);
    const refused = await issue(user.id);
    expect(refused.outcome).toBe('rate_limited');
    // Oldest is 50 minutes old: about 600 seconds remain.
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(598);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(601);
    expect(await requestCount(user.id)).toBe(5);
    expect(await tokenRows(user.id)).toEqual([]);
    ran.add('limit-hourly');
  });

  // R2: the production statements, run on real rows at a fixed t, decide to
  // the microsecond. A live clock cannot land on a boundary, so t is chosen
  // here and passed exactly as SQL.clock returns it.
  it('limit decisions and the clock text are exact to the microsecond (R2)', async () => {
    const { SQL } = verification;
    const t = '2026-12-10T12:00:00.123456Z';
    const insertAt = (userId, offset) =>
      q(
        `INSERT INTO email_verification_requests (user_id, requested_at)
         VALUES ($1, $2::timestamptz - $3::interval)`,
        [userId, t, offset]
      );
    const count = async (userId) => (await q(SQL.countRequests, [userId, t])).rows[0];

    // The review reproduction: newest 59.999200 seconds before t.
    for (const [offset, coolingDown, wait] of [
      ['59.999200 seconds', true, 1],
      ['59.999999 seconds', true, 1],
      ['0.000001 seconds', true, 60],
      ['60 seconds', false, 0],
      ['60.000001 seconds', false, 0],
    ]) {
      const user = await createUser();
      await insertAt(user.id, offset);
      const row = await count(user.id);
      expect(row.cooling_down, offset).toBe(coolingDown);
      expect(row.count, offset).toBe(1);
      expect(
        verification.retryAfterFor({
          count: row.count,
          coolingDown: row.cooling_down,
          cooldownSeconds: row.cooldown_seconds,
          windowSeconds: row.window_seconds,
        }),
        offset
      ).toBe(wait);
    }

    // Hourly window (t - 1 hour, t]: 1 microsecond inside counts and waits
    // ceil(0.000001) = 1 second; exactly 1 hour is outside and deleted.
    const hourly = await createUser();
    await insertAt(hourly.id, '59 minutes 59.999999 seconds');
    for (const minutes of [40, 30, 10, 2]) await insertAt(hourly.id, `${minutes} minutes`);
    const full = await count(hourly.id);
    expect(full.count).toBe(5);
    expect(full.window_seconds).toBe(1);
    const edge = await createUser();
    await insertAt(edge.id, '1 hour');
    expect((await count(edge.id)).count).toBe(0);
    await q(SQL.deleteOldRequests, [edge.id, t]);
    expect(await requestCount(edge.id)).toBe(0);

    // SQL.clock text goes back in unchanged, whatever the session's
    // TimeZone and DateStyle.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL TimeZone = 'America/Chicago'");
      await client.query("SET LOCAL DateStyle = 'SQL, DMY'");
      const clock = (await client.query(SQL.clock)).rows[0].t;
      expect(clock).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      const back = (
        await client.query(
          `SELECT to_char($1::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,
          [clock]
        )
      ).rows[0].t;
      expect(back).toBe(clock);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    ran.add('limit-microseconds');
  });

  it('rows older than an hour no longer count and are deleted by the next issuance', async () => {
    const user = await createUser();
    for (const ago of [
      '61 minutes',
      '90 minutes',
      '40 minutes',
      '30 minutes',
      '20 minutes',
      '10 minutes',
    ]) {
      await insertRequestAgo(user.id, ago);
    }
    const issued = await issue(user.id);
    expect(issued.outcome).toBe('issued');
    const remaining = await one(
      `SELECT count(*)::int AS n,
              bool_and(requested_at > clock_timestamp() - interval '1 hour') AS all_recent
       FROM email_verification_requests WHERE user_id = $1`,
      [user.id]
    );
    expect(remaining).toEqual({ n: 5, all_recent: true });
    ran.add('limit-old-rows');
  });

  it("limits come from shared rows: a second router instance sees the first one's slot", async () => {
    const a = await openRouter();
    const b = await openRouter();
    try {
      const user = await createUser();
      expect((await a.request(user.id)).status).toBe(202);
      const second = await b.request(user.id);
      expect(second.status).toBe(429);
      expect(second.body.code).toBe('TOO_MANY_REQUESTS');
      const retry = Number(second.headers['retry-after']);
      expect(retry).toBeGreaterThanOrEqual(1);
      expect(retry).toBeLessThanOrEqual(60);
      expect(b.sendEmail).not.toHaveBeenCalled();
      expect(await requestCount(user.id)).toBe(1);
      ran.add('limit-shared');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('a definite send failure deletes only that token and keeps the slot', async () => {
    const router = await openRouter({ sendResult: { ok: false, code: 'rejected' } });
    try {
      const user = await createUser();
      const res = await router.request(user.id);
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('EMAIL_SEND_FAILED');
      expect(await tokenRows(user.id)).toEqual([]);
      expect(await requestCount(user.id)).toBe(1);
      ran.add('compensation');
    } finally {
      await router.close();
    }
  });

  // ===========================================================================
  // Races (AC-10), sequenced with a held user row lock
  // ===========================================================================
  it('concurrent redemptions of one token: exactly one succeeds', async () => {
    const user = await createUser();
    const { token } = await issue(user.id);
    const results = await race(
      user.id,
      [0, 1, 2, 3].map(() => () => redeem(token))
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const outcomes = results.map((r) => r.value.outcome).sort();
    expect(outcomes).toEqual(['invalid', 'invalid', 'invalid', 'verified']);
    expect(await tokenRows(user.id)).toEqual([]);
    ran.add('race-redemptions');
  });

  it('concurrent issuances: one token and one counted request; the rest are 429', async () => {
    const user = await createUser();
    const results = await race(
      user.id,
      [0, 1, 2].map(() => () => issue(user.id))
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const outcomes = results.map((r) => r.value.outcome).sort();
    expect(outcomes).toEqual(['issued', 'rate_limited', 'rate_limited']);
    const issued = results.find((r) => r.value.outcome === 'issued').value;
    const rows = await tokenRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash.equals(issued.tokenHash)).toBe(true);
    expect(await requestCount(user.id)).toBe(1);
    ran.add('race-issuances');
  });

  it('issuance racing redemption: the old token is redeemed first or rejected, never both', async () => {
    // Redemption first: it verifies, and the issuance then finds the account verified.
    const a = await createUser();
    const oldA = await issue(a.id);
    await backdateRequests(a.id);
    const [redeemA, issueA] = await race(a.id, [() => redeem(oldA.token), () => issue(a.id)]);
    expect(redeemA.value).toEqual({ outcome: 'verified' });
    expect(issueA.value).toEqual({ outcome: 'already_verified' });
    expect(await tokenRows(a.id)).toEqual([]);

    // Issuance first: the replacement wins and the old token is rejected.
    const b = await createUser();
    const oldB = await issue(b.id);
    await backdateRequests(b.id);
    const [issueB, redeemB] = await race(b.id, [() => issue(b.id), () => redeem(oldB.token)]);
    expect(issueB.value.outcome).toBe('issued');
    expect(redeemB.value).toEqual({ outcome: 'invalid' });
    expect((await userRow(b.id)).email_verified_at).toBeNull();
    const rows = await tokenRows(b.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash.equals(issueB.value.tokenHash)).toBe(true);
    ran.add('race-issue-vs-redeem');
  });

  it('issuance racing an email change: no token is left bound to a stale email', async () => {
    for (const issueFirst of [true, false]) {
      const user = await createUser();
      const newEmail = `moved.${user.id}@example.test`;
      const contenders = [() => issue(user.id), () => changeEmail(user.id, newEmail)];
      const results = await race(user.id, issueFirst ? contenders : contenders.reverse());
      expect(results.every((r) => r.ok)).toBe(true);
      const current = await userRow(user.id);
      expect(current.email).toBe(newEmail);
      const rows = await tokenRows(user.id);
      for (const row of rows) expect(row.email).toBe(current.email);
      expect(rows).toHaveLength(issueFirst ? 0 : 1);
    }
    ran.add('race-issue-vs-email');
  });

  it('redemption racing an email change: nothing is verified for an address it was not issued for', async () => {
    for (const redeemFirst of [true, false]) {
      const user = await createUser();
      const { token } = await issue(user.id);
      const newEmail = `moved.${user.id}@example.test`;
      const contenders = [() => redeem(token), () => changeEmail(user.id, newEmail)];
      const results = await race(user.id, redeemFirst ? contenders : contenders.reverse());
      expect(results.every((r) => r.ok)).toBe(true);
      const outcome = results[redeemFirst ? 0 : 1].value.outcome;
      expect(outcome).toBe(redeemFirst ? 'verified' : 'invalid');
      const current = await userRow(user.id);
      expect(current.email).toBe(newEmail);
      // The new address was never verified by the old token.
      expect(current.email_verified_at).toBeNull();
      expect(await tokenRows(user.id)).toEqual([]);
    }
    ran.add('race-redeem-vs-email');
  });

  it('an older compensating delete racing a newer issuance leaves the newer token intact', async () => {
    for (const compensateFirst of [true, false]) {
      const user = await createUser();
      const older = await issue(user.id);
      await backdateRequests(user.id);
      let newer;
      const contenders = [
        () => verification.deleteIssuedToken(pool, user.id, older.tokenHash),
        () =>
          issue(user.id).then((r) => {
            newer = r;
            return r;
          }),
      ];
      const results = await race(user.id, compensateFirst ? contenders : contenders.reverse());
      expect(results.every((r) => r.ok)).toBe(true);
      expect(newer.outcome).toBe('issued');
      const rows = await tokenRows(user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash.equals(newer.tokenHash)).toBe(true);
      expect(await redeem(newer.token)).toEqual({ outcome: 'verified' });
    }
    ran.add('race-compensation-vs-issue');
  });

  it('account deletion racing issuance: 404 or a cascaded token, never leftovers or errors', async () => {
    for (const deleteFirst of [true, false]) {
      const user = await createUser();
      const contenders = [() => deleteUser(user.id), () => issue(user.id)];
      const results = await race(user.id, deleteFirst ? contenders : contenders.reverse());
      expect(results.every((r) => r.ok)).toBe(true);
      const outcome = results[deleteFirst ? 1 : 0].value.outcome;
      expect(outcome).toBe(deleteFirst ? 'not_found' : 'issued');
      expect(await tokenRows(user.id)).toEqual([]);
      expect(await requestCount(user.id)).toBe(0);
    }
    ran.add('race-delete-vs-issue');
  });

  it('account deletion racing redemption: 400 or verified-then-deleted, never leftovers or errors', async () => {
    for (const deleteFirst of [true, false]) {
      const user = await createUser();
      const { token } = await issue(user.id);
      const contenders = [() => deleteUser(user.id), () => redeem(token)];
      const results = await race(user.id, deleteFirst ? contenders : contenders.reverse());
      expect(results.every((r) => r.ok)).toBe(true);
      const outcome = results[deleteFirst ? 1 : 0].value.outcome;
      expect(outcome).toBe(deleteFirst ? 'invalid' : 'verified');
      expect(await tokenRows(user.id)).toEqual([]);
      expect(await userRow(user.id)).toBeUndefined();
    }
    ran.add('race-delete-vs-redeem');
  });

  it('a failure injected on the user UPDATE rolls back the token consumption (A-31)', async () => {
    const user = await createUser();
    const { token } = await issue(user.id);
    const id = Number(user.id);
    expect(Number.isInteger(id)).toBe(true);
    await q(`CREATE FUNCTION ww_test_fail_verify() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'synthetic injected failure'; END $$`);
    await q(`CREATE TRIGGER ww_test_fail_verify BEFORE UPDATE OF email_verified_at ON "user"
             FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION ww_test_fail_verify()`);
    try {
      await expect(redeem(token)).rejects.toThrow(/synthetic injected failure/);
      const rows = await tokenRows(user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash.equals(sha256(token))).toBe(true);
      expect((await userRow(user.id)).email_verified_at).toBeNull();
    } finally {
      await q('DROP TRIGGER ww_test_fail_verify ON "user"');
      await q('DROP FUNCTION ww_test_fail_verify()');
    }
    // The token still works once the failure is gone.
    expect(await redeem(token)).toEqual({ outcome: 'verified' });
    ran.add('atomic-update-failure');
  });

  // ===========================================================================
  // Bounded sweep (AC-27)
  // ===========================================================================
  const seedSweepRows = async () => {
    const owner = await createUser();
    await q(
      `INSERT INTO email_verification_requests (user_id, requested_at)
       SELECT $1, now() - interval '3 hours' - make_interval(secs => g) FROM generate_series(1, 150) g`,
      [owner.id]
    );
    await q(
      `INSERT INTO email_verification_requests (user_id, requested_at)
       SELECT $1, now() - interval '90 minutes' FROM generate_series(1, 20)`,
      [owner.id]
    );
    const expiredUsers = [];
    const liveUsers = [];
    for (let i = 0; i < 150; i += 1) expiredUsers.push((await createUser()).id);
    for (let i = 0; i < 10; i += 1) liveUsers.push((await createUser()).id);
    await q(
      `INSERT INTO email_verification_tokens (user_id, token_hash, email, created_at, expires_at)
       SELECT u.id, sha256(convert_to('expired-' || u.id, 'UTF8')), u.email,
              now() - interval '40 minutes', now() - interval '10 minutes'
       FROM "user" u WHERE u.id = ANY($1::int[])`,
      [expiredUsers]
    );
    await q(
      `INSERT INTO email_verification_tokens (user_id, token_hash, email, created_at, expires_at)
       SELECT u.id, sha256(convert_to('live-' || u.id, 'UTF8')), u.email,
              now(), now() + interval '30 minutes'
       FROM "user" u WHERE u.id = ANY($1::int[])`,
      [liveUsers]
    );
    return { owner, expiredUsers, liveUsers };
  };
  const sweepCounts = async ({ owner, expiredUsers, liveUsers }) =>
    one(
      `SELECT
         (SELECT count(*)::int FROM email_verification_requests
            WHERE user_id = $1 AND requested_at < now() - interval '2 hours') AS old_requests,
         (SELECT count(*)::int FROM email_verification_requests
            WHERE user_id = $1 AND requested_at >= now() - interval '2 hours') AS recent_requests,
         (SELECT count(*)::int FROM email_verification_tokens WHERE user_id = ANY($2::int[])) AS expired_tokens,
         (SELECT count(*)::int FROM email_verification_tokens WHERE user_id = ANY($3::int[])) AS live_tokens`,
      [owner.id, expiredUsers, liveUsers]
    );
  const clearSweepRows = async ({ owner, expiredUsers, liveUsers }) => {
    await q('DELETE FROM "user" WHERE id = ANY($1::int[])', [
      [owner.id, ...expiredUsers, ...liveUsers],
    ]);
  };

  it('one sweep deletes at most 100 rows per table, never recent requests or live tokens', async () => {
    // Older rows from earlier scenarios would share the 100-row budget.
    await q(
      `DELETE FROM email_verification_requests WHERE requested_at < now() - interval '2 hours'`
    );
    await q('DELETE FROM email_verification_tokens WHERE expires_at < now()');
    const seeded = await seedSweepRows();
    expect(await sweepCounts(seeded)).toEqual({
      old_requests: 150,
      recent_requests: 20,
      expired_tokens: 150,
      live_tokens: 10,
    });
    await verification.sweepExpired(pool);
    expect(await sweepCounts(seeded)).toEqual({
      old_requests: 50,
      recent_requests: 20,
      expired_tokens: 50,
      live_tokens: 10,
    });
    await verification.sweepExpired(pool);
    expect(await sweepCounts(seeded)).toEqual({
      old_requests: 0,
      recent_requests: 20,
      expired_tokens: 0,
      live_tokens: 10,
    });
    await clearSweepRows(seeded);
    ran.add('sweep-bounds');
  });

  it('the sweep skips rows locked by a live transaction instead of waiting', async () => {
    const user = await createUser();
    await q(
      `INSERT INTO email_verification_tokens (user_id, token_hash, email, created_at, expires_at)
       VALUES ($1, sha256(convert_to($3, 'UTF8')), $2,
               now() - interval '40 minutes', now() - interval '10 minutes')`,
      [user.id, user.email, `locked-${user.id}`]
    );
    await q(
      `INSERT INTO email_verification_requests (user_id, requested_at)
       VALUES ($1, now() - interval '3 hours')`,
      [user.id]
    );
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE', [user.id]);
      await holder.query('SELECT 1 FROM email_verification_tokens WHERE user_id = $1 FOR UPDATE', [
        user.id,
      ]);
      await holder.query(
        'SELECT 1 FROM email_verification_requests WHERE user_id = $1 FOR UPDATE',
        [user.id]
      );
      const started = Date.now();
      await verification.sweepExpired(pool);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await tokenRows(user.id)).toHaveLength(1);
      expect(await requestCount(user.id)).toBe(1);
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    await verification.sweepExpired(pool);
    expect(await tokenRows(user.id)).toEqual([]);
    expect(await requestCount(user.id)).toBe(0);
    ran.add('sweep-skip-locked');
  });

  it('sweeps run alongside issuance, redemption and email changes without wrong decisions', async () => {
    const seeded = await seedSweepRows();
    const limited = await createUser();
    for (const minutes of [50, 40, 30, 20, 10]) {
      await insertRequestAgo(limited.id, `${minutes} minutes`);
    }
    const issuer = await createUser();
    const redeemer = await createUser();
    const { token } = await issue(redeemer.id);
    const mover = await createUser();
    await issue(mover.id);

    const results = await Promise.all(
      [
        verification.sweepExpired(pool),
        issue(limited.id),
        verification.sweepExpired(pool),
        issue(issuer.id),
        redeem(token),
        changeEmail(mover.id, `moved.${mover.id}@example.test`),
        verification.sweepExpired(pool),
      ].map(settle)
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results[1].value.outcome).toBe('rate_limited');
    expect(results[3].value.outcome).toBe('issued');
    expect(results[4].value).toEqual({ outcome: 'verified' });
    expect(await requestCount(limited.id)).toBe(5);
    expect(await tokenRows(issuer.id)).toHaveLength(1);
    expect(await tokenRows(mover.id)).toEqual([]);
    const after = await sweepCounts(seeded);
    expect(after.recent_requests).toBe(20);
    expect(after.live_tokens).toBe(10);
    await clearSweepRows(seeded);
    ran.add('sweep-concurrent');
  });

  // ===========================================================================
  // Reference schema (database.sql) from scratch, in a second fresh schema
  // ===========================================================================
  it('database.sql initializes a fresh schema; map_items and testtable match production metadata', async () => {
    const fresh = await openSyntheticPg(pgConfig.config);
    try {
      const client = await fresh.pool.connect();
      try {
        expect((await client.query('SELECT current_schema() AS s')).rows[0].s).toBe(fresh.schema);
        expect(
          (
            await client.query(
              `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = current_schema()::regnamespace`
            )
          ).rows[0].n
        ).toBe(0);
        // One transaction: any failing statement fails the test and leaves nothing.
        await client.query('BEGIN');
        await client.query(REFERENCE_SCHEMA);
        await client.query('COMMIT');

        const rows = async (text) => (await client.query(text)).rows;

        const tables = (
          await rows(`SELECT table_name FROM information_schema.tables
                       WHERE table_schema = current_schema() ORDER BY table_name`)
        ).map((r) => r.table_name);
        expect(tables).toEqual(
          [
            'ai_usage',
            'checklist',
            'collaborators',
            'email_verification_requests',
            'email_verification_tokens',
            'itinerary',
            'itinerary_map_items',
            'items',
            'map_items',
            'packinglist',
            'trip_categories',
            'testtable',
            'trips',
            'user',
          ].sort()
        );

        expect(
          await rows(`SELECT column_name, data_type, character_maximum_length AS len,
                             numeric_precision AS precision, numeric_scale AS scale,
                             is_nullable, column_default, is_identity
                        FROM information_schema.columns
                       WHERE table_schema = current_schema() AND table_name = 'map_items'
                       ORDER BY ordinal_position`)
        ).toEqual([
          {
            column_name: 'id',
            data_type: 'integer',
            len: null,
            precision: 32,
            scale: 0,
            is_nullable: 'NO',
            column_default: "nextval('map_items_id_seq'::regclass)",
            is_identity: 'NO',
          },
          ...['title', 'description'].map((column_name) => ({
            column_name,
            data_type: 'character varying',
            len: 250,
            precision: null,
            scale: null,
            is_nullable: 'NO',
            column_default: null,
            is_identity: 'NO',
          })),
          ...['longitude', 'latitude'].map((column_name) => ({
            column_name,
            data_type: 'numeric',
            len: null,
            precision: 10,
            scale: 6,
            is_nullable: 'NO',
            column_default: null,
            is_identity: 'NO',
          })),
          {
            column_name: 'created_at',
            data_type: 'timestamp without time zone',
            len: null,
            precision: null,
            scale: null,
            is_nullable: 'NO',
            column_default: 'CURRENT_TIMESTAMP',
            is_identity: 'NO',
          },
        ]);

        expect(
          await rows(`SELECT data_type::text, start_value::text, min_value::text,
                             max_value::text, increment_by::text, cycle, cache_size::text,
                             last_value
                        FROM pg_sequences
                       WHERE schemaname = current_schema() AND sequencename = 'map_items_id_seq'`)
        ).toEqual([
          {
            data_type: 'integer',
            start_value: '1',
            min_value: '1',
            max_value: '2147483647',
            increment_by: '1',
            cycle: false,
            cache_size: '1',
            last_value: null,
          },
        ]);

        expect(
          await rows(`SELECT conname, contype, pg_get_constraintdef(oid) AS def
                        FROM pg_constraint
                       WHERE conrelid = 'map_items'::regclass ORDER BY conname`)
        ).toEqual([{ conname: 'map_items_pkey', contype: 'p', def: 'PRIMARY KEY (id)' }]);

        expect(
          await rows(`SELECT indexname, indexdef FROM pg_indexes
                       WHERE schemaname = current_schema() AND tablename = 'map_items'`)
        ).toEqual([
          {
            indexname: 'map_items_pkey',
            indexdef: `CREATE UNIQUE INDEX map_items_pkey ON ${fresh.schema}.map_items USING btree (id)`,
          },
        ]);

        expect(
          await rows(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
                       WHERE conrelid = 'itinerary_map_items'::regclass AND contype = 'f'
                         AND confrelid = 'map_items'::regclass`)
        ).toEqual([
          { def: 'FOREIGN KEY (map_item_id) REFERENCES map_items(id) ON DELETE CASCADE' },
        ]);

        // Sequence ownership as WP-02B verified in production (2026-12-15):
        // every serial-style sequence is owned (pg_depend 'a') by the column
        // whose default uses it, and testtable's is its identity sequence
        // ('i'). Same classification as the preflight's sequence section;
        // email_verification_requests_id_seq is 005's (absent in production).
        expect(
          await rows(`SELECT s.relname AS sequence, t.relname AS owned_by_table,
                             a.attname AS owned_by_column,
                             CASE d.deptype WHEN 'a' THEN 'OWNED_SEQUENCE'
                                            WHEN 'i' THEN 'IDENTITY_SEQUENCE' END AS classification
                        FROM pg_class s
                        LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass
                             AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass
                             AND d.deptype IN ('a', 'i')
                        LEFT JOIN pg_class t ON t.oid = d.refobjid
                        LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                       WHERE s.relkind = 'S' AND s.relnamespace = current_schema()::regnamespace
                       ORDER BY s.relname`)
        ).toEqual(
          [
            ['checklist_checklist_id_seq', 'checklist', 'checklist_id', 'OWNED_SEQUENCE'],
            ['collaborators_id_seq', 'collaborators', 'id', 'OWNED_SEQUENCE'],
            [
              'email_verification_requests_id_seq',
              'email_verification_requests',
              'id',
              'OWNED_SEQUENCE',
            ],
            ['items_item_id_seq', 'items', 'item_id', 'OWNED_SEQUENCE'],
            ['itinerary_itinerary_id_seq', 'itinerary', 'itinerary_id', 'OWNED_SEQUENCE'],
            ['map_items_id_seq', 'map_items', 'id', 'OWNED_SEQUENCE'],
            ['packinglist_item_id_seq', 'packinglist', 'packinglist_id', 'OWNED_SEQUENCE'],
            ['testtable_id_seq', 'testtable', 'id', 'IDENTITY_SEQUENCE'],
            ['trip_categories_category_id_seq', 'trip_categories', 'category_id', 'OWNED_SEQUENCE'],
            ['trips_trip_id_seq', 'trips', 'trip_id', 'OWNED_SEQUENCE'],
            ['users_user_id_seq', 'user', 'id', 'OWNED_SEQUENCE'],
          ].map(([sequence, owned_by_table, owned_by_column, classification]) => ({
            sequence,
            owned_by_table,
            owned_by_column,
            classification,
          }))
        );
        for (const [table, column, seq] of [
          ['"user"', 'id', 'users_user_id_seq'],
          ['packinglist', 'packinglist_id', 'packinglist_item_id_seq'],
          ['map_items', 'id', 'map_items_id_seq'],
        ]) {
          expect(
            (await client.query('SELECT pg_get_serial_sequence($1, $2) AS s', [table, column]))
              .rows[0].s
          ).toBe(`${fresh.schema}.${seq}`);
        }

        // A fresh database starts at 1 and fills the defaults; NOT NULL holds.
        // numeric(10,6), as in production: coordinates round to 6 decimals.
        const inserted = await rows(`INSERT INTO map_items (title, description, longitude, latitude)
                                     VALUES ('t', 'd', -93.2650006234, 44.9778000001)
                                     RETURNING id, longitude::text, latitude::text,
                                               created_at IS NOT NULL AS stamped`);
        expect(inserted).toEqual([
          { id: 1, longitude: '-93.265001', latitude: '44.977800', stamped: true },
        ]);
        // ...and 4 integer digits at most: out-of-range values are rejected (22003).
        await expect(
          client.query(
            `INSERT INTO map_items (title, description, longitude, latitude) VALUES ('t', 'd', 10000, 0)`
          )
        ).rejects.toMatchObject({ code: '22003' });
        await expect(
          client.query(`INSERT INTO map_items (title, longitude, latitude) VALUES ('t', 0, 0)`)
        ).rejects.toMatchObject({ code: '23502' });

        // testtable: production columns, GENERATED ALWAYS identity, primary key only.
        expect(
          await rows(`SELECT column_name, data_type, numeric_precision AS precision,
                             numeric_scale AS scale, is_nullable, column_default,
                             is_identity, identity_generation
                        FROM information_schema.columns
                       WHERE table_schema = current_schema() AND table_name = 'testtable'
                       ORDER BY ordinal_position`)
        ).toEqual([
          {
            column_name: 'id',
            data_type: 'integer',
            precision: 32,
            scale: 0,
            is_nullable: 'NO',
            column_default: null,
            is_identity: 'YES',
            identity_generation: 'ALWAYS',
          },
          ...[
            ['name', 'text', null, null],
            ['description', 'text', null, null],
            ['latitude', 'numeric', 10, 6],
            ['longitude', 'numeric', 10, 6],
          ].map(([column_name, data_type, precision, scale]) => ({
            column_name,
            data_type,
            precision,
            scale,
            is_nullable: 'YES',
            column_default: null,
            is_identity: 'NO',
            identity_generation: null,
          })),
        ]);
        expect(
          await rows(`SELECT attname, attidentity FROM pg_attribute
                       WHERE attrelid = 'testtable'::regclass AND attnum > 0 AND NOT attisdropped
                         AND attidentity <> ''`)
        ).toEqual([{ attname: 'id', attidentity: 'a' }]);
        expect(
          await rows(`SELECT conname, contype, pg_get_constraintdef(oid) AS def
                        FROM pg_constraint
                       WHERE conrelid = 'testtable'::regclass ORDER BY conname`)
        ).toEqual([{ conname: 'testtable_pkey', contype: 'p', def: 'PRIMARY KEY (id)' }]);
        expect(
          await rows(`SELECT indexname, indexdef FROM pg_indexes
                       WHERE schemaname = current_schema() AND tablename = 'testtable'`)
        ).toEqual([
          {
            indexname: 'testtable_pkey',
            indexdef: `CREATE UNIQUE INDEX testtable_pkey ON ${fresh.schema}.testtable USING btree (id)`,
          },
        ]);
        // The identity sequence carries standard integer defaults (an assumption:
        // production's own identity sequence settings were not retrieved).
        expect(
          await rows(`SELECT data_type::text, start_value::text, min_value::text,
                             max_value::text, increment_by::text, cycle, cache_size::text
                        FROM pg_sequences
                       WHERE schemaname = current_schema()
                         AND sequencename = pg_get_serial_sequence('testtable', 'id')::regclass::text`)
        ).toEqual([
          {
            data_type: 'integer',
            start_value: '1',
            min_value: '1',
            max_value: '2147483647',
            increment_by: '1',
            cycle: false,
            cache_size: '1',
          },
        ]);

        // Identity behavior: the routes' insert shape gets generated ids; an
        // explicit id is rejected (428C9) unless OVERRIDING SYSTEM VALUE; nulls allowed.
        // The client is in autocommit here, so a rejected statement changes nothing.
        // Coordinates are numeric(10,6), as in production: rounded to 6 decimals.
        expect(
          await rows(`INSERT INTO testtable (name, description, latitude, longitude)
                      VALUES ('n', 'd', 44.9778000001, -93.2650006234), (NULL, NULL, NULL, NULL)
                      RETURNING id, latitude::text, longitude::text`)
        ).toEqual([
          { id: 1, latitude: '44.977800', longitude: '-93.265001' },
          { id: 2, latitude: null, longitude: null },
        ]);
        // ...and 4 integer digits at most (22003); the failed insert uses no id
        // value the next assertions depend on, since they name ids 1 and 99 only.
        await expect(
          client.query(`INSERT INTO testtable (latitude) VALUES (10000)`)
        ).rejects.toMatchObject({ code: '22003' });
        await expect(
          client.query(`INSERT INTO testtable (id, name) VALUES (99, 'x')`)
        ).rejects.toMatchObject({ code: '428C9' });
        await expect(
          client.query(`UPDATE testtable SET id = 99 WHERE id = 1`)
        ).rejects.toMatchObject({ code: '428C9' });
        expect(
          await rows(`INSERT INTO testtable (id, name) OVERRIDING SYSTEM VALUE
                      VALUES (99, 'x') RETURNING id`)
        ).toEqual([{ id: 99 }]);
        await expect(
          client.query(`INSERT INTO testtable (id, name) OVERRIDING SYSTEM VALUE VALUES (99, 'y')`)
        ).rejects.toMatchObject({ code: '23505' });

        // Migration 005 over the reference schema confirms its objects and changes nothing.
        const objects = () =>
          rows(`SELECT c.relname, c.relkind FROM pg_class c
                 WHERE c.relnamespace = current_schema()::regnamespace ORDER BY 1`);
        const before = await objects();
        await client.query(MIGRATION_005);
        expect(await objects()).toEqual(before);
      } finally {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Not in a transaction.
        }
        client.release();
      }
    } finally {
      await fresh.drop();
    }
    ran.add('reference-schema-init');
  }, 60000);

  it('no scenario hit a deadlock or a lock timeout', () => {
    const lockErrors = errors.filter((e) => e && (e.code === '40P01' || e.code === '55P03'));
    expect(lockErrors).toEqual([]);
    expect(errors).toEqual([]);
    ran.add('no-deadlocks');
  });

  it('every planned PostgreSQL scenario ran', () => {
    expect([...ran].sort()).toEqual([...PLANNED].sort());
  });
});
