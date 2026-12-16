/* global process, setTimeout */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// R3 F41: real-PostgreSQL regression for migration 005 reconciliation
// (CMD-PG-MIG). Runs only with WW_PG_TESTS=required against the owner's
// disposable synthetic database (WW_PG_TEST_DATABASE_URL, the same guard as
// CMD-PG). It never runs migration 005: the "migration" here is a session
// that runs the real session guard and then waits for a lock on a table in
// this run's own ww_t_<hex> schema, as a migration waiting for a lock does.
//
// It proves that while such a session can still commit, migrate-005.sh
// reconcile is refused and keeps its outcome marker, whatever
// application_name the session carries, and that the session does commit
// afterwards. Real psql is the only service CLI allowed, through an
// executable allowlist.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hermeticPath } from './helpers/hermetic-exec.mjs';
import { loadSyntheticPgConfig, openSyntheticPg } from './helpers/pg-synthetic.mjs';

if (process.env.DATABASE_URL !== undefined) {
  throw new Error('migration-005-reconcile.pg.test.mjs refuses to run with DATABASE_URL set');
}
const pgConfig = loadSyntheticPgConfig(process.env);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOLS = path.join(REPO, 'scripts', 'migration-005');
const DRIVER = path.join(TOOLS, 'migrate-005.sh');
const LOCK_KEY = '5005005005';

describe.skipIf(!pgConfig.enabled)('R3 F41 reconcile against a running migration session (real PostgreSQL)', () => {
  // Collected even when skipped: everything that needs the database or psql
  // is set up in beforeAll.
  let cfg;
  let role;
  let baseUrl;
  let BIN;
  let PATH;
  let db;
  let blocker;

  beforeAll(async () => {
    cfg = pgConfig.config;
    role = cfg.user || os.userInfo().username;
    const hostForUrl = cfg.host === '::1' ? '[::1]' : cfg.host;
    baseUrl = `postgresql://${encodeURIComponent(role)}@${hostForUrl}:${cfg.port}/${cfg.database}`;
    BIN = hermeticPath({
      tools: ['bash', 'env', 'cat', 'chmod', 'cut', 'date', 'dirname', 'grep', 'mkdir', 'mktemp', 'rm', 'shasum', 'tail', 'tee', 'tr', 'psql'],
      services: ['psql'],
    });
    PATH = BIN.withFakes([]);
    if (cfg.password !== undefined) throw new Error('use a passwordless loopback role for this suite');
    db = await openSyntheticPg(cfg);
    const c = await db.pool.connect();
    try {
      await c.query('CREATE TABLE blocker (id int)');
    } finally {
      c.release();
    }
  });
  afterAll(async () => {
    if (blocker) await blocker.query('ROLLBACK').catch(() => {});
    if (blocker) blocker.release();
    if (db) await db.drop();
  });

  // A psql session: optional session guard, then wait on the blocker table,
  // then create a table and commit.
  function startMigrationSession({ urlQuery, useGuard, made }) {
    const sql = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ww-pgmig-')), 'session.sql');
    fs.writeFileSync(
      sql,
      [
        useGuard ? '' : `SELECT pg_advisory_lock(${LOCK_KEY});`,
        "SET lock_timeout = '30s';",
        `BEGIN;`,
        `LOCK TABLE ${db.schema}.blocker IN ACCESS EXCLUSIVE MODE;`,
        `CREATE TABLE ${db.schema}.${made} (id int);`,
        'COMMIT;',
        '',
      ].join('\n')
    );
    const args = [`${baseUrl}?${urlQuery}`, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `app_role=${role}`];
    if (useGuard) {
      args.push('-v', 'session_name=ww-migration-005-apply', '-f', path.join(TOOLS, 'synthetic-guard.sql'), '-f', path.join(TOOLS, 'session-guard.sql'));
    }
    args.push('-f', sql);
    const child = spawn(BIN.real.psql, args, { env: { PATH, HOME: os.tmpdir() } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
    return { child, done };
  }

  async function waitUntilBlocked(made) {
    for (let i = 0; i < 100; i++) {
      const { rows } = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE $1`,
        [`%LOCK TABLE ${db.schema}.blocker%`]
      );
      if (rows[0].n === 1) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`session for ${made} never blocked`);
  }

  function reconcile(home) {
    const res = spawnSync(BIN.real.bash, [DRIVER, 'reconcile', '--app-role', role, '--synthetic'], {
      cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'ww-pgmig-cwd-')),
      input: `${baseUrl}?sslmode=disable\n`,
      encoding: 'utf8',
      env: { PATH, HOME: home, TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ww-pgmig-tmp-')) },
      timeout: 60000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  function markerHome() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-pgmig-home-'));
    const dir = path.join(home, '.wanderwise-migration-005');
    fs.mkdirSync(dir, { mode: 0o700 });
    const marker = path.join(dir, `outcome-unknown-${cfg.host}-${cfg.database}`);
    fs.writeFileSync(marker, 'step=apply\n');
    return { home, marker };
  }

  const tableExists = async (name) =>
    (await db.pool.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`${db.schema}.${name}`])).rows[0].ok;

  it.each([
    ['the real session guard, application_name=psql in its URL', { urlQuery: 'sslmode=disable&application_name=psql', useGuard: true }],
    ['only the migration lock, application_name=psql (name not recognisable)', { urlQuery: 'sslmode=disable&application_name=psql', useGuard: false }],
  ])('%s: reconcile is refused and keeps the marker while the session can commit; it then commits', async (_n, opts) => {
    const made = `made_${opts.useGuard ? 'guard' : 'lock'}`;
    blocker = await db.pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE blocker IN ACCESS EXCLUSIVE MODE');
    const session = startMigrationSession({ ...opts, made });
    await waitUntilBlocked(made);

    const { home, marker } = markerHome();
    const first = reconcile(home);
    expect(first.status, first.out).toBe(1);
    expect(first.out).toContain('RECONCILE NOT POSSIBLE YET');
    expect(first.out).not.toContain('RECONCILED');
    expect(fs.existsSync(marker)).toBe(true);
    if (!opts.useGuard) {
      // Refused by the lock alone: no session carries a migration name.
      const { rows } = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE 'ww-migration-005-%'`
      );
      expect(rows[0].n).toBe(0);
      expect(first.out).toContain('holds the migration lock');
    }

    // The session was still able to commit.
    await blocker.query('COMMIT');
    blocker.release();
    blocker = undefined;
    const result = await session.done;
    expect(result.code, result.out).toBe(0);
    expect(await tableExists(made)).toBe(true);

    // Once it has ended, the lock no longer refuses reconcile: it goes on to
    // classify (this database's public schema has no 005 objects, so the
    // classification is STATE UNKNOWN and the marker stays).
    const second = reconcile(home);
    expect(second.out).not.toContain('holds the migration lock');
    expect(second.out).toMatch(/STATE UNKNOWN|RECONCILED/);
  }, 90000);
});
