/* global process */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// F42: scripts/email-verification-flag-state.sh, the owner's read-only check
// of the effective EMAIL_VERIFICATION_ENABLED state. No Fly access: a fake
// flyctl answers from scenario files, and the probe mode talks to a local
// HTTP server that answers as the real flag gate does (pinned in
// email-verification.app.test.mjs, "F42 effective-flag probe contract").
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(REPO, 'scripts', 'email-verification-flag-state.sh');
const ODD_VALUE = 'nonstandard-F42-value';
const OTHER_ENV = 'OTHER_SECRET_F42';

const machine = (id, state, env) => ({ id, state, config: { env: env || { TZ: 'America/Chicago', OTHER: OTHER_ENV } } });

// scenario: { machines: string (raw JSON) | {fail}, secrets: same,
//             ssh: { <id>: { out, code } } }
function fakeFly(scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-flag-fly-'));
  const write = (f, v, mode = 0o644) => fs.writeFileSync(path.join(dir, f), v, { mode });
  const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  if (scenario.machines !== undefined) write('machines.json', asText(scenario.machines));
  if (scenario.secrets !== undefined) write('secrets.json', asText(scenario.secrets));
  for (const [id, r] of Object.entries(scenario.ssh || {})) {
    write(`ssh-${id}.out`, r.out);
    write(`ssh-${id}.code`, String(r.code ?? 0));
  }
  write(
    'flyctl',
    [
      '#!/bin/bash',
      `D=${JSON.stringify(dir)}`,
      'printf "%s\\n" "$*" >> "$D/argv.log"',
      'case "$1 $2" in',
      '  "machines list") [ -f "$D/machines.json" ] || exit 1; cat "$D/machines.json"; exit 0 ;;',
      '  "secrets list") [ -f "$D/secrets.json" ] || exit 1; cat "$D/secrets.json"; exit 0 ;;',
      '  "ssh console")',
      '    id=""; prev=""; for a in "$@"; do [ "$prev" = "--machine" ] && id="$a"; prev="$a"; done',
      '    [ -f "$D/ssh-$id.out" ] || exit 1',
      '    printf "%s" "$(cat "$D/ssh-$id.out")"; echo; exit "$(cat "$D/ssh-$id.code")" ;;',
      'esac',
      'exit 9',
    ].join('\n'),
    0o755
  );
  return { dir, argv: () => (fs.existsSync(path.join(dir, 'argv.log')) ? fs.readFileSync(path.join(dir, 'argv.log'), 'utf8') : '') };
}

// Hermetic PATH: the fake, then only the system directories (bash, jq, curl,
// mktemp). A real flyctl or fly must never be reachable from these tests.
const SYSTEM_PATH = '/usr/bin:/bin';
function run(args, fly) {
  return new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT, ...args], {
      env: { PATH: `${fly.dir}:${SYSTEM_PATH}`, HOME: fly.dir, TMPDIR: fly.dir },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('test isolation', () => {
  it('no real flyctl or fly is reachable, and the fake is the one found', () => {
    for (const dir of SYSTEM_PATH.split(':')) {
      for (const name of ['flyctl', 'fly']) expect(fs.existsSync(path.join(dir, name)), `${dir}/${name}`).toBe(false);
    }
    const fly = fakeFly({});
    expect(fs.statSync(path.join(fly.dir, 'flyctl')).mode & 0o111).not.toBe(0);
  });
});

describe('runtime mode', () => {
  const NO_SECRET = [{ name: 'DATABASE_URL', digest: 'abc' }];
  const WITH_SECRET = [...NO_SECRET, { name: 'EMAIL_VERIFICATION_ENABLED', digest: 'def' }];

  it.each([
    ['unset at runtime', 'undefined', 0, 'unset (runtime)'],
    ['"false" at runtime', 'false', 0, 'set-not-true (runtime)'],
    ['a nonstandard value at runtime', ODD_VALUE, 0, 'set-not-true (runtime)'],
    ['"true" at runtime', 'true', 1, 'true (runtime)'],
  ])('a started machine with the flag %s', async (_n, value, code, line) => {
    const fly = fakeFly({
      machines: [machine('m0000001', 'started')],
      secrets: WITH_SECRET,
      ssh: { m0000001: { out: value } },
    });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(code);
    expect(r.out).toContain(line);
    expect(r.out).toContain(code === 0 ? 'RESULT: DISABLED' : 'RESULT: ENABLED');
    // Only that one variable is asked for, on that machine; nothing else shown.
    expect(fly.argv()).toContain('ssh console -a wanderwise-at --machine m0000001 --quiet -C node -p process.env.EMAIL_VERIFICATION_ENABLED');
    expect(r.out).not.toContain(ODD_VALUE);
    expect(r.out).not.toContain(OTHER_ENV);
    expect(r.out).not.toMatch(/digest|abc|def/);
  });

  it.each([
    ['ssh fails (stopped meanwhile, no access, no network)', { out: '', code: 1 }],
    ['ssh prints nothing', { out: '', code: 0 }],
    ['ssh prints two lines', { out: 'undefined\nextra', code: 0 }],
  ])('UNKNOWN when %s', async (_n, ssh) => {
    const fly = fakeFly({ machines: [machine('m0000001', 'started')], secrets: NO_SECRET, ssh: { m0000001: ssh } });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(3);
    expect(r.out).toContain('RESULT: UNKNOWN');
  });

  it.each([
    ['the machine list fails', { secrets: NO_SECRET }],
    ['the machine list is malformed JSON', { machines: '[{"id":"m0000001",', secrets: NO_SECRET }],
    ['the machine list is not an array', { machines: { id: 'm0000001' }, secrets: NO_SECRET }],
    ['the machine list is empty', { machines: [], secrets: NO_SECRET }],
    ['the machine list is two documents', { machines: '[] []', secrets: NO_SECRET }],
    ['a machine id is not plain', { machines: [machine('m1;rm -rf', 'started')], secrets: NO_SECRET }],
    ['a machine has no state', { machines: [{ id: 'm0000001' }], secrets: NO_SECRET }],
    ['the secret list fails', { machines: [machine('m0000001', 'stopped')] }],
    ['the secret list is malformed', { machines: [machine('m0000001', 'stopped')], secrets: '[{"name":' }],
    ['a secret entry has no name', { machines: [machine('m0000001', 'stopped')], secrets: [{ digest: 'x' }] }],
  ])('UNKNOWN (exit 3) when %s, and no ssh is attempted', async (_n, scenario) => {
    const fly = fakeFly(scenario);
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(3);
    expect(r.out).toContain('RESULT: UNKNOWN');
    expect(fly.argv()).not.toContain('ssh console');
  });

  it('a stopped machine with no secret and no config value is unset', async () => {
    const fly = fakeFly({ machines: [machine('m0000001', 'stopped')], secrets: NO_SECRET });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(0);
    expect(r.out).toContain('unset (machine config, no secret)');
  });

  it('a stopped machine while the secret exists cannot be judged: UNKNOWN', async () => {
    const fly = fakeFly({ machines: [machine('m0000001', 'stopped')], secrets: WITH_SECRET });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(3);
  });

  it('a stopped machine whose config sets "true" is ENABLED, its other config values unprinted', async () => {
    const fly = fakeFly({
      machines: [machine('m0000001', 'stopped', { EMAIL_VERIFICATION_ENABLED: 'true', OTHER: OTHER_ENV })],
      secrets: NO_SECRET,
    });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(1);
    expect(r.out).not.toContain(OTHER_ENV);
  });

  it('one enabled machine among several blocks the release', async () => {
    const fly = fakeFly({
      machines: [machine('m0000001', 'started'), machine('m0000002', 'started')],
      secrets: WITH_SECRET,
      ssh: { m0000001: { out: 'undefined' }, m0000002: { out: 'true' } },
    });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/m0000001 +started +unset/);
    expect(r.out).toMatch(/m0000002 +started +true/);
  });
});

describe('probe mode', () => {
  let server;
  afterEach(async () => {
    if (server) await new Promise((r) => server.close(r));
    server = undefined;
  });
  function gate(answer) {
    const seen = [];
    return new Promise((resolve) => {
      server = http.createServer((req, res) => {
        seen.push({ method: req.method, url: req.url, instance: req.headers['fly-force-instance-id'], cookie: req.headers.cookie, auth: req.headers.authorization });
        answer(req, res);
      });
      server.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${server.address().port}`, seen }));
    });
  }
  const machines = [machine('m0000001', 'started'), machine('m0000002', 'stopped')];

  it('404 NOT_FOUND from every machine is DISABLED; each machine is asked by id, without credentials', async () => {
    const { base, seen } = await gate((req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"code":"NOT_FOUND","message":"Not found"}');
    });
    const fly = fakeFly({ machines });
    const r = await run(['probe', '--base', base], fly);
    expect(r.code).toBe(0);
    expect(r.out).toContain('RESULT: DISABLED');
    expect(seen.map((s) => [s.method, s.url, s.instance])).toEqual([
      ['GET', '/api/user/email-verification/request', 'm0000001'],
      ['GET', '/api/user/email-verification/request', 'm0000002'],
    ]);
    expect(seen.every((s) => !s.cookie && !s.auth)).toBe(true);
  });

  it('405 Allow: POST from any machine is ENABLED', async () => {
    const { base } = await gate((req, res) => {
      const on = req.headers['fly-force-instance-id'] === 'm0000002';
      res.writeHead(on ? 405 : 404, { 'Content-Type': 'application/json', ...(on ? { Allow: 'POST' } : {}) });
      res.end(on ? '{"code":"METHOD_NOT_ALLOWED"}' : '{"code":"NOT_FOUND"}');
    });
    const r = await run(['probe', '--base', base], fakeFly({ machines }));
    expect(r.code).toBe(1);
  });

  it.each([
    ['the old image (SPA HTML, 200)', 200, 'text/html', '<html>spa</html>'],
    ['a 404 that is not the gate (HTML)', 404, 'text/html', '<html>404</html>'],
    ['a 500', 500, 'application/json', '{"code":"INTERNAL"}'],
    ['a redirect', 302, 'text/plain', ''],
  ])('UNKNOWN for %s', async (_n, status, type, body) => {
    const { base } = await gate((req, res) => {
      res.writeHead(status, { 'Content-Type': type, Location: '/elsewhere' });
      res.end(body);
    });
    const r = await run(['probe', '--base', base], fakeFly({ machines }));
    expect(r.code).toBe(3);
  });

  it('UNKNOWN when the server cannot be reached', async () => {
    const r = await run(['probe', '--base', 'http://127.0.0.1:9'], fakeFly({ machines }));
    expect(r.code).toBe(3);
  });

  it('refuses a non-https base URL that is not loopback', async () => {
    const r = await run(['probe', '--base', 'http://wanderwise-at.fly.dev'], fakeFly({ machines }));
    expect(r.code).toBe(2);
  });
});

describe('no other source can set the flag', () => {
  it('fly.toml [env] and the Dockerfile do not set EMAIL_VERIFICATION_ENABLED, and .env stays out of the image', () => {
    expect(fs.readFileSync(path.join(REPO, 'fly.toml'), 'utf8')).not.toContain('EMAIL_VERIFICATION_ENABLED');
    expect(fs.readFileSync(path.join(REPO, 'Dockerfile'), 'utf8')).not.toContain('EMAIL_VERIFICATION_ENABLED');
    expect(fs.readFileSync(path.join(REPO, '.dockerignore'), 'utf8')).toMatch(/^\*\*\/\.env$/m);
  });
});
