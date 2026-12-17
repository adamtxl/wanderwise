/* global process */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// F44: real-PostgreSQL regression for migration 005 preflight check 10 and
// its postcheck counterpart (CMD-PG-ROLES). Runs only with
// WW_PG_TESTS=required against the owner's disposable synthetic database
// (WW_PG_TEST_DATABASE_URL, the same guard as CMD-PG).
//
// The 005 trigger runs DELETE FROM email_verification_tokens WHERE user_id =
// NEW.id as the role that updates "user".email. For each role shape below the
// suite proves, with real roles and real privileges, that:
//   1. preflight check 10 (005 absent) predicts PASS or FAIL;
//   2. after 005 is applied, check 10 (actual privileges) agrees;
//   3. the postcheck's new check agrees;
//   4. the role really can, or really cannot, change an email once 005 is
//      applied (permission denied for table email_verification_tokens).
//
// Everything happens in this run's own ww_t_<hex> schema. Roles are
// cluster-wide, so every role this file creates is named <schema>_<suffix>
// and is dropped by this file. The migration role is a dedicated
// non-superuser login role that owns "user", as on Neon. Real psql is the
// only service CLI allowed, through an executable allowlist.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hermeticPath } from './helpers/hermetic-exec.mjs';
import { loadSyntheticPgConfig, openSyntheticPg } from './helpers/pg-synthetic.mjs';

if (process.env.DATABASE_URL !== undefined) {
  throw new Error('migration-005-preflight-roles.pg.test.mjs refuses to run with DATABASE_URL set');
}
const pgConfig = loadSyntheticPgConfig(process.env);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOLS = path.join(REPO, 'scripts', 'migration-005');
const MIGRATION_004 = fs.readFileSync(path.join(REPO, 'migrations', '004_user_email_profile.sql'), 'utf8');
const MIGRATION_005 = fs.readFileSync(path.join(REPO, 'migrations', '005_email_verification.sql'), 'utf8');
const ROLLBACK_005 = fs.readFileSync(path.join(REPO, 'migrations', '005_email_verification.rollback.sql'), 'utf8');

const POSTCHECK_NAME = 'every other non-superuser role that can UPDATE "user".email can run the 005 trigger';
const DENIED = /permission denied for table email_verification_tokens/;
// postcheck.sql pins the trigger definition to public."user", as in
// production; in this run's ww_t_<hex> schema that one check always fails.
// The tests therefore compare the exact set of failed postcheck checks.
const SCHEMA_PINNED = '005 trigger is AFTER UPDATE OF email, only when the email changes';

// A minimal schema as it was before migration 004 (as in CMD-PG).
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

// Each role shape: how it is created and granted (S = schema, U = "user",
// O = the migration role), and whether it can run the 005 trigger.
const SCENARIOS = [
  {
    key: 'neon-equivalent',
    title: 'Neon-equivalent: NOLOGIN, inherits pg_read_all_data and pg_write_all_data',
    create: 'NOLOGIN INHERIT',
    grants: ['GRANT pg_read_all_data, pg_write_all_data TO {R}'],
    can: true,
  },
  {
    key: 'read-only-inheritance-email-update',
    title: 'read-only inheritance (pg_read_all_data) plus a direct UPDATE (email) grant',
    create: 'NOLOGIN INHERIT',
    grants: ['GRANT pg_read_all_data TO {R}', 'GRANT USAGE ON SCHEMA {S} TO {R}', 'GRANT UPDATE (email) ON {U} TO {R}'],
    can: false,
  },
  {
    key: 'write-only-inheritance',
    title: 'write-only inheritance (pg_write_all_data)',
    create: 'NOLOGIN INHERIT',
    grants: ['GRANT pg_write_all_data TO {R}'],
    can: false,
  },
  {
    key: 'ordinary-login-role',
    title: 'ordinary LOGIN role with SELECT and UPDATE (email) on "user"',
    create: 'LOGIN INHERIT',
    grants: ['GRANT USAGE ON SCHEMA {S} TO {R}', 'GRANT SELECT, UPDATE (email) ON {U} TO {R}'],
    can: false,
  },
  {
    key: 'nologin-insufficient',
    title: 'NOLOGIN role with SELECT and UPDATE on "user" only (not logging in exempts nothing)',
    create: 'NOLOGIN INHERIT',
    grants: ['GRANT USAGE ON SCHEMA {S} TO {R}', 'GRANT SELECT, UPDATE ON {U} TO {R}'],
    can: false,
  },
  {
    key: 'predefined-roles-not-inherited',
    title: 'NOINHERIT member of both predefined roles, plus a direct UPDATE (email) grant',
    create: 'NOLOGIN NOINHERIT',
    grants: [
      'GRANT pg_read_all_data, pg_write_all_data TO {R}',
      'GRANT USAGE ON SCHEMA {S} TO {R}',
      'GRANT UPDATE (email) ON {U} TO {R}',
    ],
    can: false,
  },
  {
    key: 'member-of-migration-role',
    title: 'inherits the migration role (owner privileges on the new tables)',
    create: 'NOLOGIN INHERIT',
    grants: ['GRANT {O} TO {R}'],
    can: true,
  },
];

const PLANNED = ['application-role-only', ...SCENARIOS.map((s) => s.key)];
const ran = new Set();

describe.skipIf(!pgConfig.enabled)('F44 preflight check 10 and postcheck against real roles (real PostgreSQL)', () => {
  let cfg;
  let db;
  let PATH;
  let BIN;
  let owner;
  const created = new Set();

  const q = (name) => `"${name.replace(/"/g, '""')}"`;

  beforeAll(async () => {
    cfg = pgConfig.config;
    if (cfg.password !== undefined) throw new Error('use a passwordless loopback role for this suite');
    BIN = hermeticPath({ tools: ['psql'], services: ['psql'] });
    PATH = BIN.withFakes([]);
    db = await openSyntheticPg(cfg);
    owner = `${db.schema}_owner`;
    const c = await db.pool.connect();
    try {
      const { rows } = await c.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
      if (!rows[0]?.rolsuper) throw new Error('this suite needs a superuser loopback role to create test roles');
      created.add(owner);
      await c.query(`CREATE ROLE ${q(owner)} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB INHERIT`);
      await c.query(`GRANT USAGE, CREATE ON SCHEMA ${q(db.schema)} TO ${q(owner)}`);
      // The migration role's own sessions (psql below) resolve names in this
      // run's schema, as production's do in public. Dropped with the role.
      await c.query(`ALTER ROLE ${q(owner)} IN DATABASE ${q(cfg.database)} SET search_path TO ${q(db.schema)}`);
      await c.query(`SET ROLE ${q(owner)}`);
      await c.query(PRE_004_SCHEMA);
      await c.query(MIGRATION_004);
      await c.query(`INSERT INTO "user" (username, password, email) VALUES ('f44-user', 'x', 'f44-before@example.test')`);
      await c.query('RESET ROLE');
    } finally {
      c.release();
    }
  });

  afterAll(async () => {
    if (db) await db.drop();
    if (!cfg) return;
    const pg = createRequire(import.meta.url)('pg');
    const admin = new pg.Client({ host: cfg.host, port: cfg.port, user: cfg.user, database: cfg.database, ssl: false });
    await admin.connect();
    try {
      for (const role of [...created].reverse()) {
        if (!role.startsWith('ww_t_')) continue;
        await admin.query(`DROP OWNED BY ${q(role)}`).catch(() => {});
        await admin.query(`DROP ROLE IF EXISTS ${q(role)}`);
      }
    } finally {
      await admin.end();
    }
  });

  // Real psql, connected as the migration role, as the driver runs it.
  function psql(file, vars = []) {
    const hostForUrl = cfg.host === '::1' ? '[::1]' : cfg.host;
    const url = `postgresql://${encodeURIComponent(owner)}@${hostForUrl}:${cfg.port}/${cfg.database}?sslmode=disable`;
    const res = spawnSync(BIN.real.psql, [url, '-X', '-v', 'ON_ERROR_STOP=1', '-v', `app_role=${owner}`, ...vars, '-f', path.join(TOOLS, file)], {
      encoding: 'utf8',
      env: { PATH, HOME: os.tmpdir() },
      timeout: 60000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  function check(out, n) {
    const m = out.match(new RegExp(`NOTICE:\\s+(PASS|FAIL) ${n}\\. ([^\\n]*)`));
    return m ? { status: m[1], text: m[2] } : null;
  }

  function failedNames(out) {
    return [...out.matchAll(/NOTICE:\s+FAIL \d+\. ([^\n]*)/g)]
      .map((m) => [SCHEMA_PINNED, POSTCHECK_NAME].find((name) => m[1].startsWith(name)) ?? m[1])
      .sort();
  }

  function postcheckLine(out) {
    const m = out.match(/NOTICE:\s+(PASS|FAIL) \d+\. ([^\n]*)/g) || [];
    const line = m.find((l) => l.includes(POSTCHECK_NAME));
    return line ? { status: /NOTICE:\s+PASS/.test(line) ? 'PASS' : 'FAIL', text: line } : null;
  }

  async function asOwner(sql) {
    const c = await db.pool.connect();
    try {
      await c.query(`SET ROLE ${q(owner)}`);
      await c.query(sql);
    } finally {
      await c.query('RESET ROLE').catch(() => {});
      c.release();
    }
  }

  // Changes the email as the role, then rolls back: no WHERE clause, so the
  // UPDATE itself needs only UPDATE (email) on "user"; the 005 trigger's
  // DELETE is what is being tested.
  async function changeEmailAs(role) {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE ${q(role)}`);
      await c.query(`UPDATE "user" SET email = 'f44-after@example.test'`);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: String(err.message) };
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  }

  it('existing application-role behavior: only the migration role can change emails; check 10 and the postcheck pass', async () => {
    const pre = psql('preflight.sql');
    for (const n of [1, 2, 4, 5, 7, 8, 9, 10]) expect(check(pre.out, n)?.status, `check ${n}\n${pre.out}`).toBe('PASS');

    await asOwner(MIGRATION_005);
    const rerun = psql('preflight.sql');
    expect(check(rerun.out, 9)?.status, rerun.out).toBe('PASS');
    expect(check(rerun.out, 10)?.status, rerun.out).toBe('PASS');
    const post = psql('postcheck.sql', ['-v', 'expect=applied']);
    expect(failedNames(post.out), post.out).toEqual([SCHEMA_PINNED]);
    expect(postcheckLine(post.out)?.status, post.out).toBe('PASS');
    expect(await changeEmailAs(owner)).toEqual({ ok: true });

    await asOwner(ROLLBACK_005);
    const after = psql('postcheck.sql', ['-v', 'expect=rolledback']);
    expect(after.status, after.out).toBe(0);
    expect(postcheckLine(after.out)).toBeNull();
    ran.add('application-role-only');
  }, 120000);

  for (const sc of SCENARIOS) {
    it(`${sc.title}: check 10 ${sc.can ? 'passes' : 'fails'} before and after 005, the postcheck agrees, and the trigger ${sc.can ? 'runs' : 'is denied'}`, async () => {
      const role = `${db.schema}_${sc.key.replace(/-/g, '_').slice(0, 30)}`;
      const fill = (s) => s.replace('{R}', q(role)).replace('{S}', q(db.schema)).replace('{U}', `${q(db.schema)}."user"`).replace('{O}', q(owner));
      created.add(role);
      const c = await db.pool.connect();
      try {
        await c.query(`CREATE ROLE ${q(role)} ${sc.create}`);
        for (const g of sc.grants) await c.query(fill(g));
        // The shape really is a candidate: it can UPDATE "user".email.
        const { rows } = await c.query(`SELECT has_column_privilege($1, '"user"', 'email', 'UPDATE') AS can_update`, [role]);
        expect(rows[0].can_update).toBe(true);
      } finally {
        c.release();
      }
      const want = sc.can ? 'PASS' : 'FAIL';

      // 1. Prediction, 005 absent.
      const pre = psql('preflight.sql');
      expect(check(pre.out, 9)?.text, pre.out).toMatch(/absent/);
      const c10 = check(pre.out, 10);
      expect(c10?.status, pre.out).toBe(want);
      if (!sc.can) {
        expect(pre.status, pre.out).not.toBe(0);
        expect(c10.text).toContain(role);
        expect(pre.out).not.toContain('ALL PREFLIGHT CHECKS PASSED');
      }
      // The supplementary listing names the role either way.
      expect(pre.out).toContain(role);

      // 2. and 3. Actual privileges once 005 exists.
      await asOwner(MIGRATION_005);
      try {
        const rerun = psql('preflight.sql');
        expect(check(rerun.out, 9)?.status, rerun.out).toBe('PASS');
        expect(check(rerun.out, 10)?.status, rerun.out).toBe(want);
        const post = psql('postcheck.sql', ['-v', 'expect=applied']);
        const line = postcheckLine(post.out);
        expect(line?.status, post.out).toBe(want);
        expect(post.status, post.out).not.toBe(0);
        expect(failedNames(post.out), post.out).toEqual(sc.can ? [SCHEMA_PINNED] : [SCHEMA_PINNED, POSTCHECK_NAME].sort());
        if (!sc.can) expect(line.text).toContain(role);

        // 4. Reality.
        const probe = await changeEmailAs(role);
        if (sc.can) {
          expect(probe).toEqual({ ok: true });
        } else {
          expect(probe.ok).toBe(false);
          expect(probe.message).toMatch(DENIED);
        }
      } finally {
        await asOwner(ROLLBACK_005);
        const c2 = await db.pool.connect();
        try {
          await c2.query(`DROP OWNED BY ${q(role)}`);
          await c2.query(`DROP ROLE ${q(role)}`);
          created.delete(role);
        } finally {
          c2.release();
        }
      }
      ran.add(sc.key);
    }, 120000);
  }

  it('every planned scenario ran', () => {
    expect([...ran].sort()).toEqual([...PLANNED].sort());
  });
});
