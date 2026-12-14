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

function runDriver(args, input, fake) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-driver-cwd-'));
  const res = spawnSync('bash', [DRIVER, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { PATH: `${fake.dir}:${process.env.PATH}`, HOME: os.tmpdir() },
    timeout: 30000,
  });
  const logs = fs.readdirSync(cwd).filter((f) => f.startsWith('migration-005-'));
  const calls = fs.existsSync(fake.calls) ? fs.readFileSync(fake.calls, 'utf8') : '';
  return { status: res.status, out: `${res.stdout}${res.stderr}`, logs, calls, cwd };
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
    // The fake prints no postcheck success line, so the run ends at the post-check.
    expect(r.status).toBe(1);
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
