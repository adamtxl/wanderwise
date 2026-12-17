/* global Buffer, process */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// Migration 005 operator tools (scripts/migration-005). No database: the
// driver runs against a fake psql that records every invocation, and
// app-db-role.js runs against fake pools. The real-PostgreSQL rehearsal is
// owner-run (docs/migration-005-runbook.md, "Rehearsal").
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { SERVICE_CLIS, hermeticPath } from './helpers/hermetic-exec.mjs';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOLS = path.join(REPO, 'scripts', 'migration-005');
const DRIVER = path.join(TOOLS, 'migrate-005.sh');
const { describeAppRole, main } = require('../../scripts/migration-005/app-db-role.js');

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// A fake psql. FAKE_PSQL_MODE selects what it prints and its exit code; every
// call is appended to FAKE_PSQL_CALLS.
function fakePsqlDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-fake-psql-'));
  const calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(
    path.join(dir, 'psql'),
    [
      '#!/bin/bash',
      `echo "$*" >> ${JSON.stringify(calls)}`,
      `env | sed 's/^/ENV /' >> ${JSON.stringify(calls + '.env')}`,
      'mode="$(cat ' + JSON.stringify(path.join(dir, 'mode')) + ' 2>/dev/null)"',
      'case "$mode" in',
      '  pass) echo "NOTICE:  ALL PREFLIGHT CHECKS PASSED"; echo "BASELINE|users=1"; exit 0 ;;',
      '  fail-after-success-text) echo "NOTICE:  ALL PREFLIGHT CHECKS PASSED"; echo "BASELINE|users=1"; echo "ERROR: boom" >&2; exit 1 ;;',
      '  silent) exit 0 ;;',
      '  *) exit 99 ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 }
  );
  return { dir, calls, setMode: (m) => fs.writeFileSync(path.join(dir, 'mode'), m) };
}

// Executable allowlist: the fake psql, then exactly the tools the driver
// uses. Built at load time; it throws, failing the file before any test
// runs, if a real psql (or other service CLI) would be reachable.
const DRIVER_TOOLS = ['bash', 'env', 'cat', 'chmod', 'cut', 'date', 'dirname', 'grep', 'mkdir', 'mktemp', 'rm', 'shasum', 'tail', 'tee', 'tr', 'sed', 'cp'];
const BIN = hermeticPath({ tools: DRIVER_TOOLS });

// Each run gets its own HOME (the driver keeps its outcome markers there) and
// TMPDIR (its private credential directory), unless a test passes them to
// share state between runs. opts.env adds variables (inherited-environment
// tests); opts.bashArgs adds bash options; opts.bin selects another
// allowlist (recording wrappers).
function runDriver(args, input, fake, opts = {}) {
  const cwd = opts.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-cwd-'));
  const home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
  const tmp = opts.tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-tmp-'));
  const bin = opts.bin || BIN;
  const res = spawnSync(bin.real.bash, [...(opts.bashArgs || []), DRIVER, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...(opts.env || {}), PATH: bin.withFakes([{ dir: fake.dir, names: ['psql'] }]), HOME: home, TMPDIR: tmp },
    timeout: 30000,
  });
  const logs = fs.readdirSync(cwd).filter((f) => f.startsWith('migration-005-'));
  const calls = fs.existsSync(fake.calls) ? fs.readFileSync(fake.calls, 'utf8') : '';
  return { status: res.status, out: `${res.stdout}${res.stderr}`, logs, calls, cwd, home, tmp };
}

const SYNTH = 'postgresql://ww_synth_app@127.0.0.1:5432/ww_synth_x?sslmode=disable\n';
const ROLE = ['--app-role', 'ww_synth_app'];

describe('migrate-005.sh refuses before connecting', () => {
  const cases = [
    ['no step', [], ''],
    ['unknown step', ['drop', ...ROLE, '--synthetic'], SYNTH],
    ['missing --app-role', ['preflight', '--synthetic'], SYNTH],
    [
      'role name that is not a plain identifier',
      ['preflight', '--app-role', 'a"b', '--synthetic'],
      SYNTH,
    ],
    ['empty URL', ['preflight', ...ROLE, '--synthetic'], '\n'],
    [
      'pooled endpoint',
      ['preflight', ...ROLE],
      'postgresql://ww_synth_app@ep-a-pooler.example.invalid/neondb?sslmode=require\n',
    ],
    [
      'pooled endpoint with --synthetic',
      ['preflight', ...ROLE, '--synthetic'],
      'postgresql://ww_synth_app@x-pooler/ww_synth_x\n',
    ],
    ['loopback without --synthetic', ['preflight', ...ROLE], SYNTH],
    [
      '--synthetic with a remote host',
      ['preflight', ...ROLE, '--synthetic'],
      'postgresql://ww_synth_app@ep-a.example.invalid/ww_synth_x?sslmode=require\n',
    ],
    [
      '--synthetic with a non ww_synth_ database',
      ['preflight', ...ROLE, '--synthetic'],
      'postgresql://ww_synth_app@127.0.0.1/postgres\n',
    ],
    [
      'remote without sslmode',
      ['preflight', ...ROLE],
      'postgresql://ww_synth_app@ep-a.example.invalid/neondb\n',
    ],
    [
      'remote with sslmode=prefer',
      ['preflight', ...ROLE],
      'postgresql://ww_synth_app@ep-a.example.invalid/neondb?sslmode=prefer\n',
    ],
    [
      'URL user differs from --app-role',
      ['preflight', '--app-role', 'someone_else', '--synthetic'],
      SYNTH,
    ],
    [
      'not a postgresql URL',
      ['preflight', ...ROLE, '--synthetic'],
      'mysql://x@127.0.0.1/ww_synth_x\n',
    ],
  ];
  for (const [name, args, input] of cases) {
    it(name, () => {
      const fake = fakePsqlDir();
      const r = runDriver(args, input, fake);
      expect(r.status).toBe(2);
      expect(r.calls).toBe('');
      expect(r.logs).toEqual([]);
    });
  }

  it('never echoes the URL or its password', () => {
    const fake = fakePsqlDir();
    const r = runDriver(
      ['preflight', ...ROLE],
      'postgresql://ww_synth_app:pw-secret-123@ep-a-pooler.example.invalid/neondb?sslmode=require\n',
      fake
    );
    expect(r.status).toBe(2);
    expect(r.out).not.toContain('pw-secret-123');
  });
});

describe('migrate-005.sh propagates psql results', () => {
  it('a psql failure fails the step even when success text was printed first (pipefail)', () => {
    const fake = fakePsqlDir();
    fake.setMode('fail-after-success-text');
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], SYNTH, fake);
    expect(r.status).toBe(1);
    expect(r.out).toContain('PREFLIGHT FAILED');
    expect(r.calls).toContain('preflight.sql');
  });

  it('a psql exit 0 without the success line is still a failure', () => {
    const fake = fakePsqlDir();
    fake.setMode('silent');
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], SYNTH, fake);
    expect(r.status).toBe(1);
    expect(r.out).toContain('did not report success');
  });

  it('passes only with exit 0 and the success line; every call is guarded and isolated', () => {
    const fake = fakePsqlDir();
    fake.setMode('pass');
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], SYNTH, fake);
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(
      /-X -v ON_ERROR_STOP=1 -v app_role=ww_synth_app -f \S*synthetic-guard\.sql -f \S*preflight\.sql/
    );
    expect(
      fs
        .readdirSync(r.cwd)
        .some((f) => /^migration-005-baseline-127\.0\.0\.1-ww_synth_x\.txt$/.test(f))
    ).toBe(true);
  });

  it('apply stops at an unconfirmed host before running the migration', () => {
    const fake = fakePsqlDir();
    fake.setMode('pass');
    const r = runDriver(['apply', ...ROLE, '--synthetic'], `${SYNTH}not-the-host\n`, fake);
    expect(r.status).toBe(1);
    expect(r.calls).toContain('preflight.sql');
    expect(r.calls).not.toContain('005_email_verification.sql');
  });

  it('apply runs the session guard (timeouts, role, 004 enabled) in the same psql call as the migration', () => {
    const fake = fakePsqlDir();
    fake.setMode('pass');
    const r = runDriver(['apply', ...ROLE, '--synthetic'], `${SYNTH}127.0.0.1\n`, fake);
    // The fake prints no postcheck success line, so the run ends at the
    // post-check, after the migration ran: the outcome is unknown (exit 3).
    expect(r.status).toBe(3);
    expect(r.calls).toMatch(
      /-v check_004=1 -v session_name=ww-migration-005-apply -f \S*session-guard\.sql -f \S*migrations\/005_email_verification\.sql/
    );
  });
});

describe('migrate-005.sh pins the reviewed migration files', () => {
  it('its pinned hashes match migrations/005 and its rollback', () => {
    const src = fs.readFileSync(DRIVER, 'utf8');
    expect(src).toContain(
      `SHA_005=${sha256(path.join(REPO, 'migrations/005_email_verification.sql'))}`
    );
    expect(src).toContain(
      `SHA_005_ROLLBACK=${sha256(path.join(REPO, 'migrations/005_email_verification.rollback.sql'))}`
    );
  });

  it('the driver enables errexit, nounset and pipefail', () => {
    expect(fs.readFileSync(DRIVER, 'utf8')).toMatch(/^set -euo pipefail$/m);
  });
});

describe('preflight.sql, postcheck.sql and session-guard.sql', () => {
  const read = (f) => fs.readFileSync(path.join(TOOLS, f), 'utf8');

  for (const f of ['preflight.sql', 'postcheck.sql']) {
    it(`${f} runs read only and rolls back`, () => {
      const sql = read(f);
      expect(sql).toMatch(/^\\set ON_ERROR_STOP 1$/m);
      expect(sql).toMatch(/^BEGIN READ ONLY;$/m);
      expect(sql.trimEnd().endsWith('ROLLBACK;')).toBe(true);
      expect(sql).not.toMatch(/^\s*COMMIT\b/im);
      expect(sql).toMatch(/RAISE EXCEPTION '(PRE|POST)[A-Z]* FAILED/);
    });
  }

  it('the 004 trigger must be enabled, not just present', () => {
    expect(read('preflight.sql')).toMatch(/t004 IN \('O', 'A'\)/);
    expect(read('postcheck.sql')).toMatch(/t004 IN \('O', 'A'\)/);
    expect(read('session-guard.sql')).toMatch(/NOT IN \('O', 'A'\)/);
  });

  it('postcheck.sql accepts only expect=applied or expect=rolledback', () => {
    expect(read('postcheck.sql')).toMatch(/NOT IN \('applied', 'rolledback'\)/);
  });

  // F44. Behavior is proven against real roles by CMD-PG-ROLES
  // (migration-005-preflight-roles.pg.test.mjs); these guard the shape in CI.
  describe('F44: check 10 and its postcheck counterpart decide by privileges, not by name or login', () => {
    const checksBlock = (sql) => sql.slice(sql.indexOf('DO $checks$'), sql.indexOf('$checks$;'));

    it('no role is exempted by name or by being unable to log in', () => {
      for (const f of ['preflight.sql', 'postcheck.sql']) {
        const block = checksBlock(read(f));
        expect(block.length).toBeGreaterThan(0);
        expect(block).not.toMatch(/neon/i);
        expect(block).not.toMatch(/rolcanlogin/);
      }
    });

    it('preflight check 10 needs schema USAGE, DELETE and SELECT user_id, or certain inheritance, and fails closed', () => {
      const block = checksBlock(read('preflight.sql'));
      expect(block).toContain("has_table_privilege(x.oid, s.tokens, 'DELETE')");
      expect(block).toContain("has_column_privilege(x.oid, s.tokens, 'user_id', 'SELECT')");
      expect(block).toContain("has_schema_privilege(x.oid, current_schema(), 'USAGE')");
      expect(block).toContain("pg_has_role(x.oid, current_user, 'USAGE')");
      // Both predefined roles together, each inherited; never just one.
      expect(block).toMatch(
        /pg_has_role\(x\.oid, to_regrole\('pg_read_all_data'\), 'USAGE'\)\s+AND pg_has_role\(x\.oid, to_regrole\('pg_write_all_data'\), 'USAGE'\)/
      );
      expect(block).toContain('u.ok IS NOT TRUE');
      expect(block).toMatch(/SELECT 10, 'every other non-superuser role that can UPDATE "user"\.email can run the 005 trigger/);
    });

    it('postcheck checks the actual privileges of every such role, only when 005 is expected applied', () => {
      const sql = read('postcheck.sql');
      const i = sql.indexOf("'every other non-superuser role that can UPDATE \"user\".email can run the 005 trigger'");
      expect(i).toBeGreaterThan(0);
      const check = sql.slice(i, sql.indexOf('UNION ALL', i));
      expect(check).toContain("has_table_privilege(x.oid, tokens, 'DELETE')");
      expect(check).toContain("has_column_privilege(x.oid, tokens, 'user_id', 'SELECT')");
      expect(check).toContain('IS NOT TRUE');
      expect(check).toMatch(/want FROM s\s*$/);
    });
  });

  it('session-guard.sql keeps bounded lock and statement timeouts and checks the role', () => {
    const sql = read('session-guard.sql');
    expect(sql).toContain("SET lock_timeout = '5s';");
    expect(sql).toContain("SET statement_timeout = '60s';");
    expect(sql).toMatch(/current_user <> current_setting\('ww005\.app_role'\)/);
  });
});

describe('app-db-role.js', () => {
  const fakePool = (rows, fail) => ({
    query: vi.fn(async () => {
      if (fail)
        throw new Error(
          'connect ECONNREFUSED postgresql://user:pw-secret@db.example.invalid/neondb'
        );
      return { rows };
    }),
    end: vi.fn(async () => {}),
  });

  it('reports only role and database names', async () => {
    const pool = fakePool([
      {
        app_role: 'neondb_owner',
        session_role: 'neondb_owner',
        database: 'neondb',
        superuser: false,
      },
    ]);
    expect(await describeAppRole(pool)).toEqual({
      app_role: 'neondb_owner',
      session_role: 'neondb_owner',
      database: 'neondb',
      superuser: false,
    });
    expect(pool.query.mock.calls[0][0]).toMatch(/^SELECT current_user AS app_role/);
  });

  it('prints one JSON line and closes the pool', async () => {
    const pool = fakePool([{ app_role: 'r', session_role: 'r', database: 'd', superuser: false }]);
    const lines = [];
    const code = await main({
      env: { DATABASE_URL: 'postgresql://r:pw-secret@h/d' },
      loadPool: () => pool,
      out: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(lines).toEqual([
      JSON.stringify({
        ok: true,
        app_role: 'r',
        session_role: 'r',
        database: 'd',
        superuser: false,
      }),
    ]);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('on failure prints a generic message, never the error or the URL', async () => {
    const pool = fakePool([], true);
    const lines = [];
    const code = await main({
      env: { DATABASE_URL: 'postgresql://user:pw-secret@db.example.invalid/neondb' },
      loadPool: () => pool,
      out: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).not.toMatch(/pw-secret|example\.invalid|ECONNREFUSED|postgresql:/);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('without DATABASE_URL exits 2 and never loads the pool', async () => {
    const loadPool = vi.fn();
    const lines = [];
    expect(await main({ env: {}, loadPool, out: (l) => lines.push(l) })).toBe(2);
    expect(loadPool).not.toHaveBeenCalled();
    expect(Buffer.from(lines.join('')).length).toBeGreaterThan(0);
  });
});

// Every file under dir, recursively, with its contents.
function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(f));
    else out.push([f, fs.readFileSync(f, 'utf8')]);
  }
  return out;
}

// A fake psql that also captures the password file it was given, if any.
function capturingPsqlDir() {
  const fake = fakePsqlDir();
  const real = path.join(fake.dir, 'psql');
  fs.renameSync(real, path.join(fake.dir, 'psql-inner'));
  fs.writeFileSync(
    real,
    [
      '#!/bin/bash',
      'if [ -n "${PGPASSFILE:-}" ]; then',
      // Copied with its mode (cp -p) and checked in Node, which is portable
      // across macOS and GNU stat.
      `  cp -p "$PGPASSFILE" ${JSON.stringify(path.join(fake.dir, 'passfile.copy'))}`,
      `  cat "$PGPASSFILE" >> ${JSON.stringify(path.join(fake.dir, 'passfile.seen'))}`,
      `  echo "$PGPASSFILE" >> ${JSON.stringify(path.join(fake.dir, 'passfile.path'))}`,
      'fi',
      `exec ${JSON.stringify(path.join(fake.dir, 'psql-inner'))} "$@"`,
    ].join('\n'),
    { mode: 0o755 }
  );
  const read = (f) => (fs.existsSync(path.join(fake.dir, f)) ? fs.readFileSync(path.join(fake.dir, f), 'utf8') : '');
  return { ...fake, read };
}

describe('F40 migrate-005.sh keeps the password out of arguments, environments and logs', () => {
  const SECRET = 'S3cr3t-F40';
  const PW_URL = `postgresql://ww_synth_app:p%40ss%3Aw%5Cd-${SECRET}@127.0.0.1:5432/ww_synth_x?sslmode=disable\n`;

  it.each(['pass', 'fail-after-success-text'])('psql mode %s: password only in a private 0600 file, removed afterwards', (mode) => {
    const fake = capturingPsqlDir();
    fake.setMode(mode);
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], PW_URL, fake);
    expect(r.status).toBe(mode === 'pass' ? 0 : 1);
    // psql was called with the URL minus its password.
    expect(r.calls).toContain('postgresql://ww_synth_app@127.0.0.1:5432/ww_synth_x?sslmode=disable -X ');
    expect(r.calls).not.toContain(SECRET);
    // The password, decoded and escaped for the password file format.
    expect(fake.read('passfile.seen')).toBe(`*:*:*:*:p@ss\\:w\\\\d-${SECRET}\n`);
    const copy = fs.statSync(path.join(fake.dir, 'passfile.copy'));
    expect(copy.isFile()).toBe(true);
    expect(copy.mode & 0o777).toBe(0o600);
    // psql's environment holds only the file's path.
    const env = fake.read('calls.txt.env');
    expect(env).toMatch(/^ENV PGPASSFILE=/m);
    expect(env).not.toContain(SECRET);
    expect(env).not.toMatch(/^ENV PGPASSWORD=/m);
    // Nothing persistent holds it: output, logs, baseline, HOME, TMPDIR.
    expect(r.out).not.toContain(SECRET);
    for (const dir of [r.cwd, r.home, r.tmp]) {
      for (const [f, text] of filesUnder(dir)) expect(text, f).not.toContain(SECRET);
    }
    // The private directory is gone.
    const used = fake.read('passfile.path').trim().split('\n')[0];
    expect(used.startsWith(r.tmp)).toBe(true);
    expect(fs.existsSync(path.dirname(used))).toBe(false);
  });

  it('without a password in the URL, no password file is used', () => {
    const fake = capturingPsqlDir();
    fake.setMode('pass');
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], SYNTH, fake);
    expect(r.status).toBe(0);
    expect(fake.read('calls.txt.env')).not.toMatch(/^ENV PGPASSFILE=/m);
    expect(fs.readdirSync(r.tmp)).toEqual([]);
  });

  const refused = [
    ['host override', 'sslmode=disable&host=ep-a.example.invalid'],
    ['hostaddr override', 'hostaddr=10.0.0.1'],
    ['port override', 'port=6543'],
    ['dbname override', 'dbname=neondb'],
    ['user override', 'user=someone'],
    ['password in the query', `password=${SECRET}`],
    ['passfile in the query', 'passfile=/tmp/x'],
    ['service in the query', 'service=prod'],
    ['options in the query', 'options=-csearch_path%3Dx'],
    ['sslpassword in the query', `sslpassword=${SECRET}`],
    ['an unknown parameter', 'target_session_attrs=any'],
  ];
  it.each(refused)('refuses %s before connecting', (_n, query) => {
    const fake = fakePsqlDir();
    const r = runDriver(
      ['preflight', ...ROLE, '--synthetic'],
      `postgresql://ww_synth_app@127.0.0.1:5432/ww_synth_x?${query}\n`,
      fake
    );
    expect(r.status).toBe(2);
    expect(r.calls).toBe('');
    expect(r.out).toContain('is not allowed');
    expect(r.out).not.toContain(SECRET);
  });

  it('refuses a multi-host URL', () => {
    const fake = fakePsqlDir();
    const r = runDriver(['preflight', ...ROLE], 'postgresql://ww_synth_app@ep-a.example.invalid,ep-b.example.invalid/neondb?sslmode=require\n', fake);
    expect(r.status).toBe(2);
    expect(r.calls).toBe('');
  });

  it.each([
    ['a truncated escape', 'pw%4'],
    ['a non-hex escape', 'pw%zz'],
    ['an encoded line feed', 'pw%0Ax'],
    ['an encoded NUL', 'pw%00x'],
  ])('refuses a password with %s, without echoing it', (_n, pw) => {
    const fake = fakePsqlDir();
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], `postgresql://ww_synth_app:${pw}${SECRET}@127.0.0.1/ww_synth_x\n`, fake);
    expect(r.status).toBe(2);
    expect(r.calls).toBe('');
    expect(r.out).not.toContain(SECRET);
    expect(fs.readdirSync(r.tmp)).toEqual([]);
  });
});

// Absolute path: the fakes run on the driver's allowlisted PATH.
const SLEEP = ['/bin/sleep', '/usr/bin/sleep'].find((f) => fs.existsSync(f));

// A fake psql whose answer depends on which file it is asked to run.
// STATE keys: apply (ok|lost), applied (pass|fail), absent (pass|fail),
// guard (pass|fail).
function statefulPsqlDir(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-fake-psql-'));
  const calls = path.join(dir, 'calls.txt');
  const stateFile = path.join(dir, 'state');
  const set = (st) => fs.writeFileSync(stateFile, Object.entries(st).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  set(state);
  fs.writeFileSync(
    path.join(dir, 'psql'),
    [
      '#!/bin/bash',
      `echo "$*" >> ${JSON.stringify(calls)}`,
      `. ${JSON.stringify(stateFile)}`,
      // reconcile.sql and its postcheck.sql run in one session.
      'if [[ "$*" == *reconcile.sql* ]]; then',
      '  [ "$guard" = pass ] || { echo "ERROR:  RECONCILE NOT POSSIBLE YET" >&2; exit 3; }',
      '  echo "NOTICE:  NO OPEN MIGRATION-005 SESSIONS"',
      'fi',
      'case "$*" in',
      '  *expect=applied*postcheck.sql*) [ "$applied" = pass ] && { echo "NOTICE:  ALL POSTCHECK CHECKS PASSED (expect=applied)"; echo "BASELINE|users=1"; exit "${finish:-0}"; }; exit 3 ;;',
      '  *expect=rolledback*postcheck.sql*) [ "$absent" = pass ] && { echo "NOTICE:  ALL POSTCHECK CHECKS PASSED (expect=rolledback)"; echo "BASELINE|users=1"; exit "${finish:-0}"; }; exit 3 ;;',
      '  *preflight.sql*) echo "NOTICE:  ALL PREFLIGHT CHECKS PASSED"; echo "BASELINE|users=1"; exit 0 ;;',
      '  *005_email_verification.rollback.sql* | *005_email_verification.sql*)',
      `    [ "\${slow:-0}" = 1 ] && ${JSON.stringify(SLEEP)} 1`,
      '    [ "$apply" = ok ] && exit 0',
      '    echo "psql: error: server closed the connection unexpectedly" >&2; exit 2 ;;',
      'esac',
      'exit 99',
    ].join('\n'),
    { mode: 0o755 }
  );
  return { dir, calls, set };
}
const callsOf = (fake) => (fs.existsSync(fake.calls) ? fs.readFileSync(fake.calls, 'utf8').trim().split('\n').filter(Boolean) : []);

describe('F41 migrate-005.sh never reports an unknown outcome as a rollback', () => {
  const APPLY_INPUT = `${SYNTH}127.0.0.1\n`;

  it('a lost connection during apply is OUTCOME UNKNOWN (exit 3), not retried, and blocks further changes', () => {
    const fake = statefulPsqlDir({ apply: 'lost', applied: 'fail', absent: 'pass', guard: 'pass' });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-cwd-'));
    const r = runDriver(['apply', ...ROLE, '--synthetic'], APPLY_INPUT, fake, { home, cwd });
    expect(r.status).toBe(3);
    expect(r.out).toContain('OUTCOME UNKNOWN');
    expect(r.out).toContain('reconcile');
    expect(r.out).not.toMatch(/nothing was applied|nothing was dropped/i);
    expect(callsOf(fake).filter((c) => c.includes('005_email_verification.sql'))).toHaveLength(1);
    const markers = fs.readdirSync(path.join(home, '.wanderwise-migration-005'));
    expect(markers).toEqual(['outcome-unknown-127.0.0.1-ww_synth_x']);

    // apply and rollback are refused before connecting.
    for (const step of ['apply', 'rollback']) {
      const before = callsOf(fake).length;
      const again = runDriver([step, ...ROLE, '--synthetic'], APPLY_INPUT, fake, { home, cwd });
      expect(again.status).toBe(2);
      expect(again.out).toContain('REFUSED');
      expect(callsOf(fake).length).toBe(before);
    }
    // Read-only steps still run.
    expect(runDriver(['preflight', ...ROLE, '--synthetic'], SYNTH, fake, { home, cwd }).status).toBe(0);
  });

  it.each([
    ['an open migration session', { guard: 'fail', applied: 'fail', absent: 'pass' }, 'RECONCILE NOT POSSIBLE YET'],
    ['failed applied check after success output', { guard: 'pass', applied: 'pass', absent: 'fail', finish: 2 }, 'RECONCILE NOT POSSIBLE YET'],
    ['failed absent check after success output', { guard: 'pass', applied: 'fail', absent: 'pass', finish: 2 }, 'RECONCILE NOT POSSIBLE YET'],
    ['a partial state', { guard: 'pass', applied: 'fail', absent: 'fail' }, 'STATE UNKNOWN'],
  ])('reconcile with %s keeps the marker and exits 1', (_n, st, msg) => {
    const fake = statefulPsqlDir({ apply: 'lost', ...st });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    expect(runDriver(['apply', ...ROLE, '--synthetic'], APPLY_INPUT, fake, { home }).status).toBe(3);
    const r = runDriver(['reconcile', ...ROLE, '--synthetic'], SYNTH, fake, { home });
    expect(r.status).toBe(1);
    expect(r.out).toContain(msg);
    expect(fs.readdirSync(path.join(home, '.wanderwise-migration-005'))).toHaveLength(1);
    expect(callsOf(fake).filter((c) => /005_email_verification(\.rollback)?\.sql/.test(c))).toHaveLength(1);
  });

  it.each([
    ['absent', { applied: 'fail', absent: 'pass' }, 'ABSENT'],
    ['applied', { applied: 'pass', absent: 'fail' }, 'APPLIED'],
  ])('reconcile that finds 005 %s clears the marker; only then may a change run', (_n, st, word) => {
    const fake = statefulPsqlDir({ apply: 'lost', guard: 'pass', ...st });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    expect(runDriver(['apply', ...ROLE, '--synthetic'], APPLY_INPUT, fake, { home }).status).toBe(3);
    const before = callsOf(fake).length;
    const r = runDriver(['reconcile', ...ROLE, '--synthetic'], SYNTH, fake, { home });
    expect(r.status).toBe(0);
    expect(r.out).toContain(`RECONCILED: migration 005 is ${word}`);
    expect(fs.readdirSync(path.join(home, '.wanderwise-migration-005'))).toEqual([]);
    // reconcile ran only read-only files.
    const reconcileCalls = callsOf(fake).slice(before);
    expect(reconcileCalls[0]).toContain('reconcile.sql');
    expect(reconcileCalls.join('\n')).not.toMatch(/005_email_verification(\.rollback)?\.sql|session-guard/);
    fake.set({ apply: 'ok', applied: 'pass', absent: 'pass', guard: 'pass' });
    expect(runDriver(['apply', ...ROLE, '--synthetic'], APPLY_INPUT, fake, { home }).status).toBe(0);
  });

  it('apply that ran but failed its post-check is OUTCOME UNKNOWN and keeps the marker', () => {
    const fake = statefulPsqlDir({ apply: 'ok', applied: 'fail', absent: 'fail', guard: 'pass' });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    const r = runDriver(['apply', ...ROLE, '--synthetic'], APPLY_INPUT, fake, { home });
    expect(r.status).toBe(3);
    expect(r.out).toContain('POSTCHECK FAILED');
    expect(r.out).toContain('OUTCOME UNKNOWN');
    expect(fs.readdirSync(path.join(home, '.wanderwise-migration-005'))).toHaveLength(1);
  });

  it('a lost connection during rollback is OUTCOME UNKNOWN too', () => {
    const fake = statefulPsqlDir({ apply: 'lost', applied: 'pass', absent: 'fail', guard: 'pass' });
    const r = runDriver(['rollback', ...ROLE, '--synthetic'], APPLY_INPUT, fake);
    expect(r.status).toBe(3);
    expect(r.out).toContain('OUTCOME UNKNOWN');
    expect(r.out).not.toMatch(/nothing was dropped/i);
  });

  it('a validated apply leaves no marker', () => {
    const fake = statefulPsqlDir({ apply: 'ok', applied: 'pass', absent: 'fail', guard: 'pass' });
    const r = runDriver(['apply', ...ROLE, '--synthetic'], APPLY_INPUT, fake);
    expect(r.status).toBe(0);
    expect(r.out).toContain('MIGRATION 005 APPLIED AND VALIDATED');
    expect(fs.readdirSync(path.join(r.home, '.wanderwise-migration-005'))).toEqual([]);
  });

  it('the driver has no retry loop and no guaranteed-rollback claim', () => {
    const src = fs.readFileSync(DRIVER, 'utf8');
    expect(src).not.toMatch(/nothing was applied|nothing was dropped/i);
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(code.match(/run_psql apply /g)).toHaveLength(1);
    expect(code.match(/run_psql rollback /g)).toHaveLength(1);
    expect(code).not.toMatch(/^\s*(while|until|for)\b[^\n]*\n(?:[^\n]*\n){0,6}?[^\n]*run_psql (apply|rollback)/m);
    expect(fs.readFileSync(path.join(TOOLS, 'reconcile.sql'), 'utf8')).toMatch(/BEGIN READ ONLY;[\s\S]*ROLLBACK;\s*$/);
  });
});

// ---------------------------------------------------------------------------
// R3 F40: inherited exports and automatic export mode
// ---------------------------------------------------------------------------
describe('R3 F40 migrate-005.sh with a hostile inherited environment', () => {
  const SECRET = 'S3cr3t-F40-inherited';
  const PW_URL = `postgresql://ww_synth_app:pw-${SECRET}@127.0.0.1:5432/ww_synth_x?sslmode=disable\n`;
  // Every name the driver assigns that ever holds the URL, the password or a
  // value derived from them, plus its loop and local variables.
  const CREDENTIAL_NAMES = [
    'WW_URL', 'REST', 'AUTHORITY', 'HOSTPORT', 'USERINFO', 'URL_USER', 'URL_PASS', 'HAS_PASS', 'PATHQ',
    'QUERY', 'PARAM', 'REPLY', 'ESCAPED', 'PASSFILE_ENV', 'PRIVATE_DIR', 's', 'c', 'ch', 'hex', 'out',
  ];

  it('values exported into the driver never reach any child process, and its own values are not exported', () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-rec-')), 'exec.log');
    const bin = hermeticPath({ tools: DRIVER_TOOLS, recordTo: log });
    const fake = capturingPsqlDir();
    fake.setMode('pass');
    const env = Object.fromEntries(CREDENTIAL_NAMES.map((n) => [n, `inherited-${n}-${SECRET}`]));
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], PW_URL, fake, { env, bin });
    expect(r.status).toBe(0);
    const recorded = fs.readFileSync(log, 'utf8');
    // Many children ran (mktemp, tr, chmod, tee, grep, env, ...).
    expect((recorded.match(/^EXEC /gm) || []).length).toBeGreaterThan(10);
    expect(recorded).toMatch(/^EXEC tr$/m);
    expect(recorded).toMatch(/^EXEC mktemp$/m);
    // Neither the inherited values nor the URL's password reach any child,
    // in its environment or its arguments.
    expect(recorded).not.toContain(SECRET);
    for (const n of CREDENTIAL_NAMES) expect(recorded).not.toMatch(new RegExp(`^ENV ${n}=`, 'm'));
    expect(fake.read('calls.txt.env')).not.toContain(SECRET);
    expect(r.calls).not.toContain(SECRET);
    expect(r.out).not.toContain(SECRET);
    for (const dir of [r.cwd, r.home, r.tmp]) {
      for (const [f, text] of filesUnder(dir)) expect(text, f).not.toContain(SECRET);
    }
  });

  it.each([
    ['bash -a (allexport)', { bashArgs: ['-a'] }],
    ['bash -o allexport', { bashArgs: ['-o', 'allexport'] }],
    ['SHELLOPTS=allexport inherited', { env: { SHELLOPTS: 'allexport' } }],
    ['bash -x (xtrace)', { bashArgs: ['-x'] }],
    ['SHELLOPTS=xtrace inherited', { env: { SHELLOPTS: 'xtrace' } }],
    ['BASH_ENV set', { env: { BASH_ENV: '/dev/null' } }],
    ['ENV set', { env: { ENV: '/dev/null' } }],
    ['an inherited shell function', { env: { 'BASH_FUNC_tee%%': '() { cat; }' } }],
  ])('refuses before reading the URL or running anything: %s', (_n, opts) => {
    const fake = capturingPsqlDir();
    fake.setMode('pass');
    const r = runDriver(['preflight', ...ROLE, '--synthetic'], PW_URL, fake, opts);
    expect(r.status).toBe(2);
    expect(r.calls).toBe('');
    expect(r.out).not.toContain(SECRET);
    expect(fs.readdirSync(r.tmp)).toEqual([]);
  });

  it('every credential-bearing name is cleared at start (static)', () => {
    const src = fs.readFileSync(DRIVER, 'utf8');
    const unset = src.match(/^unset -v ([\s\S]*?)\nset \+a$/m);
    expect(unset).not.toBeNull();
    const names = unset[1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
    for (const n of CREDENTIAL_NAMES) expect(names, n).toContain(n);
    // The guards come before the URL is read.
    expect(src.indexOf('unset -v WW_URL')).toBeLessThan(src.indexOf('read -rs WW_URL'));
    expect(src.indexOf('case "$-" in *x* | *a*)')).toBeLessThan(src.indexOf('read -rs WW_URL'));
  });
});

// ---------------------------------------------------------------------------
// R3 F41: session identity cannot be overridden; one driver per target
// ---------------------------------------------------------------------------
describe('R3 F41 migrate-005.sh session identity and concurrent runs', () => {
  it.each([
    ['application_name', 'sslmode=disable&application_name=psql'],
    ['application_name alone', 'application_name=ww-migration-005-apply'],
    ['fallback_application_name', 'fallback_application_name=x'],
  ])('refuses %s in the URL before connecting', (_n, query) => {
    const fake = fakePsqlDir();
    const r = runDriver(['reconcile', ...ROLE, '--synthetic'], `postgresql://ww_synth_app@127.0.0.1:5432/ww_synth_x?${query}\n`, fake);
    expect(r.status).toBe(2);
    expect(r.calls).toBe('');
    expect(r.out).toContain('is not allowed');
  });

  it('apply and rollback pass a fixed session name; the guard takes the migration advisory lock; reconcile classifies under it', () => {
    const src = fs.readFileSync(DRIVER, 'utf8');
    expect(src).toMatch(/run_psql apply -v check_004=1 -v session_name=ww-migration-005-apply \\/);
    expect(src).toMatch(/run_psql rollback -v session_name=ww-migration-005-rollback \\/);
    expect(src).toMatch(/-f "\$HERE\/reconcile\.sql" -v expect="\$expect" -f "\$HERE\/postcheck\.sql"/);
    expect(src).not.toMatch(/application_name\) ;;/);
    const guard = fs.readFileSync(path.join(TOOLS, 'session-guard.sql'), 'utf8');
    expect(guard).toMatch(/pg_try_advisory_lock\(5005005005\)/);
    expect(guard).toMatch(/set_config\('application_name', :'session_name', false\)/);
    const rec = fs.readFileSync(path.join(TOOLS, 'reconcile.sql'), 'utf8');
    expect(rec).toMatch(/pg_try_advisory_lock\(5005005005\)/);
    // Session-level lock (kept after reconcile.sql's ROLLBACK for postcheck.sql).
    expect(rec).not.toMatch(/pg_try_advisory_xact_lock/);
  });

  it('reconcile refused by the lock keeps the marker even when the state looks absent', () => {
    const fake = statefulPsqlDir({ apply: 'lost', guard: 'fail', applied: 'fail', absent: 'pass' });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    expect(runDriver(['apply', ...ROLE, '--synthetic'], `${SYNTH}127.0.0.1\n`, fake, { home }).status).toBe(3);
    const r = runDriver(['reconcile', ...ROLE, '--synthetic'], SYNTH, fake, { home });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('RECONCILED');
    expect(fs.readdirSync(path.join(home, '.wanderwise-migration-005')).filter((f) => f.startsWith('outcome-unknown'))).toHaveLength(1);
  });

  it('a second driver run on the same target while one is running is refused with zero psql calls', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    const state = path.join(home, '.wanderwise-migration-005');
    fs.mkdirSync(state, { mode: 0o700 });
    const lock = path.join(state, 'lock-127.0.0.1-ww_synth_x');
    fs.mkdirSync(lock);
    // This test process stands in for the running driver.
    fs.writeFileSync(path.join(lock, 'pid'), `${process.pid}\n`);
    for (const step of ['apply', 'rollback', 'reconcile']) {
      const fake = statefulPsqlDir({ apply: 'ok', guard: 'pass', applied: 'pass', absent: 'fail' });
      const r = runDriver([step, ...ROLE, '--synthetic'], `${SYNTH}127.0.0.1\n`, fake, { home });
      expect(r.status, step).toBe(2);
      expect(r.out).toContain('another migrate-005 run');
      expect(callsOf(fake)).toEqual([]);
    }
    // The other run's lock is left alone.
    expect(fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim()).toBe(String(process.pid));
  });

  it('a lock left by a driver that no longer exists is taken over, and released at exit', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    const state = path.join(home, '.wanderwise-migration-005');
    fs.mkdirSync(state, { mode: 0o700 });
    const lock = path.join(state, 'lock-127.0.0.1-ww_synth_x');
    fs.mkdirSync(lock);
    const gone = spawnSync(BIN.real.bash, ['-c', 'echo $$']).stdout.toString().trim();
    fs.writeFileSync(path.join(lock, 'pid'), `${gone}\n`);
    const fake = statefulPsqlDir({ apply: 'ok', guard: 'pass', applied: 'pass', absent: 'fail' });
    const r = runDriver(['apply', ...ROLE, '--synthetic'], `${SYNTH}127.0.0.1\n`, fake, { home });
    expect(r.status).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('two apply runs started together: at most one reaches psql for the migration', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
    const fake = statefulPsqlDir({ apply: 'ok', guard: 'pass', applied: 'pass', absent: 'fail' });
    // The fake migration holds for a moment so the runs overlap.
    fs.appendFileSync(path.join(fake.dir, 'state'), 'slow=1\n');
    const { spawn } = await import('node:child_process');
    const start = () =>
      new Promise((resolve) => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-cwd-'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-tmp-'));
        const child = spawn(BIN.real.bash, [DRIVER, 'apply', ...ROLE, '--synthetic'], {
          cwd,
          env: { PATH: BIN.withFakes([{ dir: fake.dir, names: ['psql'] }]), HOME: home, TMPDIR: tmp },
        });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        child.stdin.end(`${SYNTH}127.0.0.1\n`);
        child.on('close', (code) => resolve({ code, out }));
      });
    const results = await Promise.all([start(), start()]);
    const codes = results.map((x) => x.code).sort();
    expect(codes).toEqual([0, 2]);
    expect(callsOf(fake).filter((c) => c.includes('005_email_verification.sql'))).toHaveLength(1);
  });
});
