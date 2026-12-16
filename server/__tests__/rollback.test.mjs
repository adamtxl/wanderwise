/*
  WP-01D rollback tests. Simulated rehearsal: a stub flyctl and a
  local health server stand in for Fly; no production access.
*/
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import http from 'http';
import process from 'process';
import { setTimeout } from 'timers';

import { hermeticPath } from './helpers/hermetic-exec.mjs';

const root = process.cwd();
const rollbackSh = join(root, '.github/scripts/rollback.sh');
const recordPy = join(root, '.github/scripts/record-known-good.py');

let healthServer;
let healthUrl;
let healthOk = true;

beforeAll(async () => {
  healthServer = http.createServer((req, res) => {
    res.writeHead(healthOk ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: healthOk ? 'ok' : 'unavailable' }));
  });
  await new Promise((r) => healthServer.listen(0, '127.0.0.1', r));
  healthUrl = `http://127.0.0.1:${healthServer.address().port}/healthz`;
});
afterAll(() => healthServer.close());

function stubFlyctl({ releases, deployExit = 0, deployDelay = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'wp01d-'));
  const log = join(dir, 'flyctl.log');
  const script = join(dir, 'flyctl');
  writeFileSync(
    script,
    `#!/usr/bin/env bash
echo "$@" >> ${log}
if [ "$1" = "releases" ]; then cat <<'JSON'
${JSON.stringify(releases)}
JSON
elif [ "$1" = "deploy" ]; then sleep ${deployDelay}; exit ${deployExit}; fi
`
  );
  chmodSync(script, 0o755);
  return { script, log, dir };
}

// Executable allowlist for rollback.sh and smoke-check.sh: the stub flyctl
// (named by FLYCTL), then exactly the tools they use. Built at load time; it
// throws, failing the file before any test runs, if a real flyctl, fly or gh
// would be reachable. flock is optional (macOS has none; those tests fail
// as before without a stand-in on PATH). No inherited environment.
const BIN = hermeticPath({
  tools: ['bash', 'env', 'dirname', 'curl', 'awk', 'mktemp', 'rm', 'sleep', 'python3', 'openssl', 'cat', 'tr', 'head', 'grep', 'sed', 'date', 'seq'],
  optional: ['flock'],
});

function runRollback(env, args = []) {
  const fakes = env.FLYCTL ? [{ dir: dirname(env.FLYCTL), names: ['flyctl'] }] : [];
  return new Promise((resolve) => {
    execFile(
      BIN.real.bash,
      [rollbackSh, ...args],
      {
        env: {
          PATH: BIN.withFakes(fakes),
          HOME: mkdtempSync(join(tmpdir(), 'wp01d-home-')),
          TMPDIR: tmpdir(),
          HEALTH_URL: healthUrl,
          SMOKE_ATTEMPTS: '3',
          SMOKE_DELAY: '0',
          EXPECTED_CONTRACT: 'legacy',
          ...env,
        },
      },
      (error, stdout, stderr) => {
        resolve({ code: error ? error.code : 0, stdout, stderr });
      }
    );
  });
}

const releases = [
  { Version: 42, Status: 'complete', ImageRef: 'registry.fly.io/wanderwise-at:git-bad' },
  { Version: 41, Status: 'complete', ImageRef: 'registry.fly.io/wanderwise-at:git-good' },
];

describe('rollback rehearsal (simulated Fly)', () => {
  it('successful rollback deploys previous image and verifies health', async () => {
    healthOk = true;
    const { script, log, dir } = stubFlyctl({ releases });
    const result = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') }, [
      'registry.fly.io/wanderwise-at:git-good',
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Rollback complete and healthy');
    expect(readFileSync(log, 'utf8')).toContain(
      'deploy --app wanderwise-at --image registry.fly.io/wanderwise-at:git-good'
    );
  });

  it('missing explicit image fails without deploying (no auto-selection)', async () => {
    const { script, log, dir } = stubFlyctl({ releases: [releases[0]] });
    const result = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('Explicit rollback image required');
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('deploy');
  });

  it('failed rollback deploy exits nonzero with recovery guidance', async () => {
    const { script, dir } = stubFlyctl({ releases, deployExit: 1 });
    const result = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') }, [
      'registry.fly.io/wanderwise-at:git-good',
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('Rollback deploy failed');
    expect(result.stdout).toContain('rollback-runbook.md');
  });

  it('failed health verification after rollback exits nonzero', async () => {
    healthOk = false;
    const { script, dir } = stubFlyctl({ releases });
    const result = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') }, [
      'registry.fly.io/wanderwise-at:git-good',
    ]);
    healthOk = true;
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('health verification failed');
  });

  it('concurrent rollback is rejected by the lock', async () => {
    healthOk = true;
    const { script, dir } = stubFlyctl({ releases, deployDelay: 2 });
    const env = { FLYCTL: script, LOCK_FILE: join(dir, 'lock') };
    const first = runRollback(env, ['registry.fly.io/wanderwise-at:git-good']);
    await new Promise((r) => setTimeout(r, 300));
    const second = await runRollback(env, ['registry.fly.io/wanderwise-at:git-good']);
    expect(second.code).not.toBe(0);
    expect(second.stdout).toContain('already in progress');
    expect((await first).code).toBe(0);
  });

  it('refuses images outside the app registry namespace', async () => {
    const { script, dir } = stubFlyctl({ releases });
    const result = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') }, [
      'registry.fly.io/other-app:evil',
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('Refusing to roll back');
  });
});

describe('rollback workflow wiring', () => {
  const rollbackYml = readFileSync(join(root, '.github/workflows/rollback.yml'), 'utf8');
  const ciYml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');

  it('is manual-dispatch only with explicit confirmation', () => {
    expect(rollbackYml).toContain('workflow_dispatch');
    expect(rollbackYml).not.toContain('push:');
    expect(rollbackYml).toContain('CONFIRM_INPUT: ${{ inputs.confirm }}');
    expect(rollbackYml).toContain('[ "$CONFIRM_INPUT" != "ROLLBACK" ]');
    expect(rollbackYml).not.toContain('inputs.confirm !=');
    // No input interpolation inside run scripts.
    for (const line of rollbackYml.split('\n')) {
      if (line.trim().startsWith('run:')) expect(line).not.toContain('inputs.');
    }
  });

  it('shares the deploy concurrency group', () => {
    expect(rollbackYml).toContain('group: fly-deploy-master');
    expect(ciYml).toContain('group: fly-deploy-master');
    expect(rollbackYml).toContain('cancel-in-progress: false');
  });

  it('records known-good release and labels images by commit', () => {
    expect(ciYml).toContain('Record current release history');
    expect(ciYml).toContain('--image-label git-${{ github.sha }}');
    expect(ciYml).toContain('check-deploy-freshness.sh');
    expect(ciYml).toContain('smoke-check.sh');
  });
});

describe('explicit target selection', () => {
  it('duplicate-image history C,C,B: operator-selected B is deployed', async () => {
    healthOk = true;
    const dup = [
      { Version: 44, Status: 'complete', ImageRef: 'registry.fly.io/wanderwise-at:git-c' },
      { Version: 43, Status: 'complete', ImageRef: 'registry.fly.io/wanderwise-at:git-c' },
      { Version: 42, Status: 'complete', ImageRef: 'registry.fly.io/wanderwise-at:git-b' },
    ];
    const { script, log, dir } = stubFlyctl({ releases: dup });
    const result = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') }, [
      'registry.fly.io/wanderwise-at:git-b',
    ]);
    expect(result.code).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain('--image registry.fly.io/wanderwise-at:git-b');
  });

  it('prior rollback history: defective image behind current is not auto-selected', async () => {
    healthOk = true;
    const { script, log, dir } = stubFlyctl({ releases });
    const noArg = await runRollback({ FLYCTL: script, LOCK_FILE: join(dir, 'lock') });
    expect(noArg.code).not.toBe(0);
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('deploy');
  });
});

describe('record-known-good capture', () => {
  function runRecord(content) {
    const dir = mkdtempSync(join(tmpdir(), 'wp01d-rec-'));
    const file = join(dir, 'releases.json');
    writeFileSync(file, content);
    return new Promise((resolve) => {
      execFile('python3', [recordPy, file], (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr })
      );
    });
  }

  it('genuinely empty history succeeds and is recorded', async () => {
    const r = await runRecord('[]');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('genuinely empty');
  });

  it('valid history records current release with health caveat', async () => {
    const r = await runRecord(JSON.stringify(releases));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('git-bad');
    expect(r.stdout).toContain('not verified healthy');
  });

  it('malformed JSON fails closed', async () => {
    const r = await runRecord('not json{');
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('capture failed');
  });

  it('unexpected shapes fail closed', async () => {
    for (const bad of ['{}', '[42]', '[{"Status": 7}]', '[{"ImageRef": null}]']) {
      const r = await runRecord(bad);
      expect(r.code).not.toBe(0);
    }
  });

  it('rejects unrecognizable entries and unusable complete metadata', async () => {
    const img = 'registry.fly.io/wanderwise-at:git-good';
    const bad = [
      [{}],
      [{ version: 42, status: 'complete', image: img }], // wrong field names
      [{ Version: 42, Status: 'complete' }], // complete, missing ImageRef
      [{ Version: { n: 42 }, Status: 'complete', ImageRef: img }],
      [{ Version: 42, Status: 'complete', ImageRef: '   ' }],
      [{ Version: 42, Status: 'complete', ImageRef: '' }],
      [{ Version: 0, Status: 'complete', ImageRef: img }],
      [{ Version: -1, Status: 'complete', ImageRef: img }],
      [{ Version: 4.2, Status: 'complete', ImageRef: img }],
      [{ Version: true, Status: 'complete', ImageRef: img }],
      [{ Version: 42, Status: 'mystery', ImageRef: img }],
      [{ Version: 42, ImageRef: img }], // missing Status
      [{ Status: 'complete', ImageRef: img }], // missing Version
      // Current complete unusable: older valid must not substitute.
      [
        { Version: 43, Status: 'complete', ImageRef: ' ' },
        { Version: 42, Status: 'complete', ImageRef: img },
      ],
    ];
    for (const entry of bad) {
      const r = await runRecord(JSON.stringify(entry));
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('capture failed');
    }
  });

  it('accepts representative valid Fly responses', async () => {
    const full = [
      {
        ID: 'rel_123',
        Version: 42,
        Status: 'complete',
        Description: 'Deploy',
        Reason: 'deploy',
        Stable: true,
        ImageRef: 'registry.fly.io/wanderwise-at:git-abc123',
        CreatedAt: '2026-12-14T19:00:00Z',
        User: { ID: 'u1', Name: 'Adam', Email: 'a@example.com' },
      },
      {
        ID: 'rel_122',
        Version: 41,
        Status: 'failed',
        ImageRef: '',
        CreatedAt: '2026-12-14T18:00:00Z',
      },
      { ID: 'rel_121', Version: 40, Status: 'pending', CreatedAt: '2026-12-14T17:00:00Z' },
    ];
    const r = await runRecord(JSON.stringify(full));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('v42');
    expect(r.stdout).toContain('git-abc123');
  });

  it('ci capture has no fail-open fallback and freshness follows capture', () => {
    const ciYml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    expect(ciYml).not.toContain("|| echo '[]'");
    expect(ciYml.indexOf('Record current release history')).toBeLessThan(
      ciYml.indexOf('Check deployment freshness')
    );
    expect(ciYml.indexOf('Check deployment freshness')).toBeLessThan(
      ciYml.indexOf('Deploy to Fly')
    );
  });
});

describe('workflow input validation', () => {
  const rollbackYml = readFileSync(join(root, '.github/workflows/rollback.yml'), 'utf8');

  it('restricts rollback to trusted master ref', () => {
    expect(rollbackYml).toContain("if: github.ref == 'refs/heads/master'");
    expect(rollbackYml).toContain('[ "$WORKFLOW_REF" != "refs/heads/master" ]');
  });

  it('requires nonblank reason and explicit image via env vars', () => {
    expect(rollbackYml).toContain('REASON_INPUT: ${{ inputs.reason }}');
    expect(rollbackYml).toContain('IMAGE_INPUT: ${{ inputs.image }}');
    expect(rollbackYml).toContain('reason must be nonblank');
    expect(rollbackYml).toContain('required: true');
  });

  it('confirmation comparison is case-sensitive shell equality', () => {
    // Simulate the exact shell test the workflow runs.
    const check = (value) =>
      new Promise((resolve) => {
        execFile(
          'bash',
          ['-c', '[ "$CONFIRM_INPUT" = "ROLLBACK" ]'],
          {
            env: { ...process.env, CONFIRM_INPUT: value },
          },
          (error) => resolve(error ? error.code : 0)
        );
      });
    return Promise.all([
      expect(check('ROLLBACK')).resolves.toBe(0),
      expect(check('rollback')).resolves.not.toBe(0),
      expect(check('Rollback')).resolves.not.toBe(0),
      expect(check(' ROLLBACK')).resolves.not.toBe(0),
    ]);
  });
});

describe('F4 prerequisites before flyctl', () => {
  it.each([
    ['invalid contract', { EXPECTED_CONTRACT: 'bogus' }],
    ['v2 missing token', { EXPECTED_CONTRACT: 'v2', READINESS_TOKEN: '' }],
  ])('%s: zero deployment commands', async (_n, env) => {
    const { script, log, dir } = stubFlyctl({ releases });
    const result = await runRollback(
      { FLYCTL: script, LOCK_FILE: join(dir, 'lock'), ...env },
      ['registry.fly.io/wanderwise-at:git-good']
    );
    expect(result.code).not.toBe(0);
    const logged = existsSync(log) ? readFileSync(log, 'utf8') : '';
    expect(logged).not.toContain('deploy');
  });
  it('legacy rollback works without readiness token', async () => {
    const { script, dir } = stubFlyctl({ releases });
    const result = await runRollback(
      { FLYCTL: script, LOCK_FILE: join(dir, 'lock'), EXPECTED_CONTRACT: 'legacy', READINESS_TOKEN: '' },
      ['registry.fly.io/wanderwise-at:git-good']
    );
    expect(result.code).toBe(0);
  });
});

describe('F39 readiness credential is not inherited by flyctl', () => {
  const TOKEN = 'f39-rollback-synthetic-credential-5e8a';
  it.each(['v2', 'legacy'])('%s rollback: flyctl never sees the token; only a v2 smoke check sends it', async (contract) => {
    const seen = { readyzTokens: [] };
    const server = http.createServer((req, res) => {
      const marker = contract === 'v2' ? { 'X-Health-Contract': '2' } : {};
      res.writeHead(200, { ...marker, 'Content-Type': 'application/json' });
      if (req.url === '/healthz') return res.end('{"status":"ok"}');
      seen.readyzTokens.push(req.headers['x-readiness-token']);
      res.end(JSON.stringify({ status: 'ok', contract: 2, nonce: req.headers['x-readiness-nonce'], checked_at: new Date().toISOString() }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const dir = mkdtempSync(join(tmpdir(), 'f39-rb-'));
    const log = join(dir, 'flyctl.log');
    const fly = join(dir, 'flyctl');
    writeFileSync(fly, `#!/usr/bin/env bash
{
  if [[ "$1" == deploy ]]; then echo DEPLOY; fi
  if [[ -n "\${READINESS_TOKEN+x}" || "$*" == *"${TOKEN}"* ]] || env | grep -Fq -- "${TOKEN}"; then
    echo CREDENTIAL_PRESENT
  fi
} >> ${JSON.stringify(log)}
exit 0
`);
    chmodSync(fly, 0o755);
    try {
      const result = await runRollback(
        {
          FLYCTL: fly,
          LOCK_FILE: join(dir, 'lock'),
          HEALTH_URL: `http://127.0.0.1:${server.address().port}`,
          SMOKE_ATTEMPTS: '1',
          EXPECTED_CONTRACT: contract,
          READINESS_TOKEN: TOKEN,
        },
        ['registry.fly.io/wanderwise-at:git-good']
      );
      expect(result.code).toBe(0);
      const logged = readFileSync(log, 'utf8');
      expect(logged.trim()).toBe('DEPLOY');
      expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
      expect(seen.readyzTokens).toEqual(contract === 'v2' ? [TOKEN] : []);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
