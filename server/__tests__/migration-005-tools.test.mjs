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

// Each run gets its own HOME (the driver keeps its outcome markers there) and
// TMPDIR (its private credential directory), unless a test passes them to
// share state between runs.
function runDriver(args, input, fake, opts = {}) {
  const cwd = opts.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-cwd-'));
  const home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-home-'));
  const tmp = opts.tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-tmp-'));
  const res = spawnSync('bash', [DRIVER, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { PATH: `${fake.dir}:${process.env.PATH}`, HOME: home, TMPDIR: tmp },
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
      /-v check_004=1 -f \S*session-guard\.sql -f \S*migrations\/005_email_verification\.sql/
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
      `  { stat -f '%Lp' "$PGPASSFILE" 2>/dev/null || stat -c '%a' "$PGPASSFILE"; } >> ${JSON.stringify(path.join(fake.dir, 'passfile.mode'))}`,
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
    expect(fake.read('passfile.mode').trim()).toBe('600');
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
      'case "$*" in',
      '  *reconcile.sql*) [ "$guard" = pass ] && { echo "NOTICE:  NO OPEN MIGRATION-005 SESSIONS"; exit 0; }; echo "ERROR:  RECONCILE NOT POSSIBLE YET"; exit 3 ;;',
      '  *expect=applied*postcheck.sql*) [ "$applied" = pass ] && { echo "NOTICE:  ALL POSTCHECK CHECKS PASSED (expect=applied)"; echo "BASELINE|users=1"; exit 0; }; exit 3 ;;',
      '  *expect=rolledback*postcheck.sql*) [ "$absent" = pass ] && { echo "NOTICE:  ALL POSTCHECK CHECKS PASSED (expect=rolledback)"; echo "BASELINE|users=1"; exit 0; }; exit 3 ;;',
      '  *preflight.sql*) echo "NOTICE:  ALL PREFLIGHT CHECKS PASSED"; echo "BASELINE|users=1"; exit 0 ;;',
      '  *005_email_verification.rollback.sql* | *005_email_verification.sql*)',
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
