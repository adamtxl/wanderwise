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

import { SERVICE_CLIS, assertNoServiceCli, hermeticPath } from './helpers/hermetic-exec.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(REPO, 'scripts', 'email-verification-flag-state.sh');
const ODD_VALUE = 'nonstandard-F42-value';
const OTHER_ENV = 'OTHER_SECRET_F42';

const machine = (id, state, env) => ({ id, state, config: { env: env || { TZ: 'America/Chicago', OTHER: OTHER_ENV } } });

// scenario: { machines: string (raw JSON) | {fail}, secrets: same,
//             ssh: { <id>: { out, code } | { remote: string | null } } }
// { remote } runs the exact -C command the script sends, under sh -c, with
// this test's node first on PATH and the flag set to that value (null:
// unset), as the machine would. { out, code } replays arbitrary output.
const NODE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-flag-node-'));
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
function fakeFly(scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-flag-fly-'));
  const write = (f, v, mode = 0o644) => fs.writeFileSync(path.join(dir, f), v, { mode });
  const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  if (scenario.machines !== undefined) write('machines.json', asText(scenario.machines));
  if (scenario.secrets !== undefined) write('secrets.json', asText(scenario.secrets));
  for (const [id, r] of Object.entries(scenario.ssh || {})) {
    if ('remote' in r) {
      write(`ssh-${id}.remote`, r.remote === null ? '' : r.remote);
      write(`ssh-${id}.mode`, r.remote === null ? 'unset' : 'set');
    } else {
      write(`ssh-${id}.out`, r.out);
      write(`ssh-${id}.code`, String(r.code ?? 0));
    }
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
      '    id=""; cmd=""; prev=""; for a in "$@"; do [ "$prev" = "--machine" ] && id="$a"; [ "$prev" = "-C" ] && cmd="$a"; prev="$a"; done',
      '    printf "%s\\n" "$cmd" >> "$D/remote-commands.log"',
      '    if [ -f "$D/ssh-$id.mode" ]; then',
      `      P=${JSON.stringify(NODE_DIR)}:/usr/bin:/bin`,
      '      if [ "$(cat "$D/ssh-$id.mode")" = unset ]; then env -i PATH="$P" sh -c "$cmd"; exit $?; fi',
      '      env -i PATH="$P" EMAIL_VERIFICATION_ENABLED="$(cat "$D/ssh-$id.remote")" sh -c "$cmd"; exit $?',
      '    fi',
      '    [ -f "$D/ssh-$id.out" ] || exit 1',
      // {NONCE} in a replayed line stands for the nonce the script sent.
      '    out="$(cat "$D/ssh-$id.out")"; n="${cmd##* }"; out="${out//\\{NONCE\\}/$n}"',
      '    printf "%s" "$out"; echo; exit "$(cat "$D/ssh-$id.code")" ;;',
      'esac',
      'exit 9',
    ].join('\n'),
    0o755
  );
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  return { dir, argv: () => read('argv.log'), remoteCommands: () => read('remote-commands.log') };
}

// Executable allowlist: the fake flyctl, then symlinks to exactly the tools
// the script uses. Built at load time; it throws (failing the whole file
// before any test runs) if a real service CLI would be reachable.
const BIN = hermeticPath({
  tools: ['bash', 'sh', 'env', 'jq', 'curl', 'mktemp', 'rm', 'od', 'tr', 'awk', 'tail', 'cat'],
});
function run(args, fly) {
  return new Promise((resolve) => {
    const child = spawn(path.join(BIN.binDir, 'bash'), [SCRIPT, ...args], {
      env: { PATH: BIN.withFakes([{ dir: fly.dir, names: ['flyctl'] }]), HOME: fly.dir, TMPDIR: fly.dir },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('test isolation', () => {
  it('no real service CLI is reachable, and the fake is the one found', () => {
    for (const name of SERVICE_CLIS) expect(fs.existsSync(path.join(BIN.binDir, name)), name).toBe(false);
    const fly = fakeFly({});
    expect(fs.statSync(path.join(fly.dir, 'flyctl')).mode & 0o111).not.toBe(0);
    expect(() => BIN.withFakes([{ dir: fly.dir, names: ['flyctl'] }])).not.toThrow();
  });

  it('a fake without its executable bit is refused before anything runs', () => {
    const fly = fakeFly({});
    fs.chmodSync(path.join(fly.dir, 'flyctl'), 0o644);
    expect(() => BIN.withFakes([{ dir: fly.dir, names: ['flyctl'] }])).toThrow(/not executable/);
  });

  it('a PATH that reaches a real-looking service CLI is refused', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-flag-elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'flyctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(() => assertNoServiceCli(`${BIN.binDir}:${elsewhere}`)).toThrow(/real flyctl is reachable/);
  });
});

describe('runtime mode', () => {
  const NO_SECRET = [{ name: 'DATABASE_URL', digest: 'abc' }];
  const WITH_SECRET = [...NO_SECRET, { name: 'EMAIL_VERIFICATION_ENABLED', digest: 'def' }];

  it.each([
    ['unset at runtime', null, 0, 'unset (runtime)'],
    ['"false" at runtime', 'false', 0, 'set-not-true (runtime)'],
    ['empty at runtime', '', 0, 'set-not-true (runtime)'],
    ['"TRUE" at runtime', 'TRUE', 0, 'set-not-true (runtime)'],
    ['a nonstandard value at runtime', ODD_VALUE, 0, 'set-not-true (runtime)'],
    ['"true" at runtime', 'true', 1, 'true (runtime)'],
  ])('a started machine with the flag %s', async (_n, value, code, line) => {
    const fly = fakeFly({
      machines: [machine('m0000001', 'started')],
      secrets: WITH_SECRET,
      ssh: { m0000001: { remote: value } },
    });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(code);
    expect(r.out).toContain(line);
    expect(r.out).toContain(code === 0 ? 'RESULT: DISABLED' : 'RESULT: ENABLED');
    // Only that one variable is read, on that machine, classified remotely
    // with a fresh nonce; nothing else is shown.
    expect(fly.argv()).toContain('ssh console -a wanderwise-at --machine m0000001 --quiet -C node -e ');
    const cmd = fly.remoteCommands().trim();
    expect(cmd).toMatch(/^node -e "const v=process\.env\.EMAIL_VERIFICATION_ENABLED;[^"$`\\]*" [0-9a-f]{24}$/);
    expect(cmd.match(/process\.env\.[A-Z_]+/g)).toEqual(['process.env.EMAIL_VERIFICATION_ENABLED']);
    expect(r.out).not.toContain(ODD_VALUE);
    expect(r.out).not.toContain(OTHER_ENV);
    expect(r.out).not.toMatch(/digest|abc|def/);
  });

  it.each([
    ['ssh fails (stopped meanwhile, no access, no network)', { out: '', code: 1 }],
    ['ssh prints nothing', { out: '', code: 0 }],
    ['ssh prints two lines', { out: 'undefined\nextra', code: 0 }],
    // F42 R3: unexpected single-line output is never DISABLED.
    ['ssh prints an unexpected single line (old node -p form)', { out: 'undefined', code: 0 }],
    ['ssh prints an unexpected single line ("false")', { out: 'false', code: 0 }],
    ['ssh prints an unexpected single line (an error)', { out: 'Error: connection reset', code: 0 }],
    ['ssh prints a well-formed line with another nonce', { out: 'WWFLAG:000000000000000000000000:unset', code: 0 }],
    ['ssh prints a well-formed line with an unknown class', { out: 'WWFLAG:{NONCE}:disabled', code: 0 }],
    ['ssh prints the expected line plus extra text', { out: 'WWFLAG:{NONCE}:unset trailing', code: 0 }],
    ['ssh prints the expected line but exits nonzero', { out: 'WWFLAG:{NONCE}:unset', code: 1 }],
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

  // F42 R3: missing or malformed configuration, and states other than
  // started and stopped, are never judged DISABLED.
  it.each([
    ['a stopped machine with no config', { id: 'm0000001', state: 'stopped' }],
    ['a stopped machine with config null', { id: 'm0000001', state: 'stopped', config: null }],
    ['a stopped machine with config but no env', { id: 'm0000001', state: 'stopped', config: {} }],
    ['a stopped machine whose env is not an object', { id: 'm0000001', state: 'stopped', config: { env: ['TZ'] } }],
    ['a stopped machine whose flag is the Boolean false', machine('m0000001', 'stopped', { EMAIL_VERIFICATION_ENABLED: false })],
    ['a stopped machine whose flag is the Boolean true', machine('m0000001', 'stopped', { EMAIL_VERIFICATION_ENABLED: true })],
    ['a stopped machine whose flag is a number', machine('m0000001', 'stopped', { EMAIL_VERIFICATION_ENABLED: 0 })],
    ['a stopped machine whose flag is null', machine('m0000001', 'stopped', { EMAIL_VERIFICATION_ENABLED: null })],
    ['a started machine with no config', { id: 'm0000001', state: 'started' }],
    ['a started machine whose flag is the Boolean false', machine('m0000001', 'started', { EMAIL_VERIFICATION_ENABLED: false })],
    ['a suspended machine', machine('m0000001', 'suspended')],
    ['a machine being replaced', machine('m0000001', 'replacing')],
    ['a created (never started) machine', machine('m0000001', 'created')],
    ['a machine with an empty state', machine('m0000001', '')],
  ])('UNKNOWN (exit 3) for %s, never DISABLED', async (_n, m) => {
    const fly = fakeFly({
      machines: [m],
      secrets: NO_SECRET,
      ssh: { m0000001: { remote: null } },
    });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(3);
    expect(r.out).toContain('RESULT: UNKNOWN');
    expect(r.out).not.toContain('RESULT: DISABLED');
    // A malformed config is not looked past by asking the machine instead.
    expect(fly.argv()).not.toContain('ssh console');
  });

  it('one bad machine among good ones still blocks the release', async () => {
    const fly = fakeFly({
      machines: [machine('m0000001', 'started'), machine('m0000002', 'stopped', { EMAIL_VERIFICATION_ENABLED: false })],
      secrets: NO_SECRET,
      ssh: { m0000001: { remote: null } },
    });
    const r = await run(['runtime'], fly);
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/m0000001 +started +unset \(runtime\)/);
    expect(r.out).toMatch(/m0000002 +stopped +unknown/);
  });

  it('one enabled machine among several blocks the release', async () => {
    const fly = fakeFly({
      machines: [machine('m0000001', 'started'), machine('m0000002', 'started')],
      secrets: WITH_SECRET,
      ssh: { m0000001: { remote: null }, m0000002: { remote: 'true' } },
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
