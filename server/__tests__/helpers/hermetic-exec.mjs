/* global process */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
//
// Executable allowlist for tests that run scripts which call service CLIs
// (flyctl, gh, psql). Such a script must only ever reach a test fake: if a
// fake is missing or not executable, the lookup must fail, never fall
// through to a real CLI (see the R2 incident report: a fake without its
// executable bit let the real flyctl run).
//
// hermeticPath() builds a directory of symlinks to exactly the named tools,
// resolved once from the inherited PATH, and returns a PATH of only the fake
// directories and that directory. It throws, before any script runs, when:
// - a requested tool is a service CLI or is missing;
// - a fake is not a regular executable file;
// - any service CLI name resolves on the returned PATH outside a fake
//   directory.
// Call it at module load time so a failure stops the whole file.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVICE_CLIS = Object.freeze([
  'fly',
  'flyctl',
  'gh',
  'psql',
  'pg_dump',
  'pg_restore',
  'createdb',
  'dropdb',
  'neonctl',
  'neon',
]);

function isExecutableFile(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function resolveOnPath(name, searchPath) {
  for (const dir of (searchPath || '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

// python3 is often a version-manager shim that needs its own PATH entries;
// link the real interpreter instead.
function resolveTool(name, inherited) {
  if (name === 'node') return process.execPath;
  if (name === 'python3') {
    const shim = resolveOnPath('python3', inherited);
    if (!shim) return null;
    return execFileSync(shim, ['-I', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      env: { PATH: inherited, HOME: process.env.HOME || os.tmpdir() },
    }).trim();
  }
  return resolveOnPath(name, inherited);
}

/**
 * @param {{ tools: string[], optional?: string[], recordTo?: string, services?: string[] }} spec
 *   tools: required system tools; optional: linked when present (for
 *   example flock, which macOS lacks). recordTo: instead of symlinks, each
 *   tool is a wrapper that appends its arguments and full environment to
 *   this file before running the real tool. services: service CLIs this
 *   file may run for real, named explicitly (only psql, for the loopback
 *   synthetic-database suites); every other service CLI stays refused.
 * @returns {{ binDir: string, real: Record<string, string>,
 *   withFakes: (fakes: { dir: string, names: string[] }[]) => string }}
 *   withFakes returns the PATH for one run: the fake directories, then the
 *   allowlist. It checks each named fake is an executable file first.
 */
export function hermeticPath({ tools, optional = [], recordTo, services = [] }) {
  for (const name of services) {
    if (name !== 'psql') throw new Error(`hermetic-exec: ${name} may not run for real in tests`);
  }
  const inherited = process.env.PATH || '';
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-hermetic-bin-'));
  const real = {};
  const envTool = recordTo ? resolveTool('env', inherited) : null;
  const sedTool = recordTo ? resolveTool('sed', inherited) : null;
  if (recordTo && !(envTool && sedTool)) throw new Error('hermetic-exec: env or sed not found');
  for (const name of [...tools, ...optional]) {
    if (SERVICE_CLIS.includes(name) && !services.includes(name)) throw new Error(`hermetic-exec: ${name} is a service CLI and cannot be allowlisted`);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`hermetic-exec: bad tool name ${name}`);
    const found = resolveTool(name, inherited);
    if (!found) {
      if (optional.includes(name)) continue;
      throw new Error(`hermetic-exec: required tool ${name} not found`);
    }
    real[name] = found;
    if (recordTo) {
      fs.writeFileSync(
        path.join(binDir, name),
        [
          '#!/bin/sh',
          `{ printf 'EXEC %s\\n' ${JSON.stringify(name)}; printf 'ARGV %s\\n' "$*"; ${JSON.stringify(envTool)} | ${JSON.stringify(sedTool)} 's/^/ENV /'; } >> ${JSON.stringify(recordTo)}`,
          `exec ${JSON.stringify(found)} "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
    } else {
      fs.symlinkSync(found, path.join(binDir, name));
    }
  }
  assertNoServiceCli(binDir, [], services);
  const withFakes = (fakes) => {
    for (const fake of fakes) {
      for (const name of fake.names) {
        if (!isExecutableFile(path.join(fake.dir, name))) {
          throw new Error(`hermetic-exec: fake ${name} is missing or not executable in ${fake.dir}`);
        }
      }
    }
    const PATH = [...fakes.map((f) => f.dir), binDir].join(path.delimiter);
    assertNoServiceCli(PATH, fakes.map((f) => f.dir), services);
    return PATH;
  };
  return { binDir, real, withFakes };
}

/**
 * Throws if any service CLI resolves on searchPath outside the fake dirs.
 * @param {string} searchPath
 * @param {string[]} fakeDirs
 * @param {string[]} allowed service CLIs this caller linked on purpose
 */
export function assertNoServiceCli(searchPath, fakeDirs = [], allowed = []) {
  for (const name of SERVICE_CLIS) {
    if (allowed.includes(name)) continue;
    const found = resolveOnPath(name, searchPath);
    if (found && !fakeDirs.includes(path.dirname(found))) {
      throw new Error(`hermetic-exec: a real ${name} is reachable at ${found}; refusing to run`);
    }
  }
}
