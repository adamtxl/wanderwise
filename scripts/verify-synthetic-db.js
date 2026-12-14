// @ts-check
// Owner-run preflight for the manual email verification acceptance procedure
// (docs/email-verification.md, "Owner manual acceptance"). Never run by
// automation against anything but a disposable synthetic database.
//
//   node <repo>/scripts/verify-synthetic-db.js
//
// Refuses, before connecting, unless:
// - there is no .env file in the current working directory (dotenv in
//   server/server.js would read it);
// - no PG* environment variable is set (they could redirect libpq-style
//   defaults);
// - DATABASE_URL is postgresql://<user>@<loopback host>[:port]/ww_synth_<name>
//   with exactly the query 'sslmode=disable' and nothing else.
//
// Only then requires server/modules/pool.js, the application's own
// connection path (it reads DATABASE_URL when loaded), and runs SELECT
// statements only, to confirm the database identity, the loopback server
// address, the disposable marker comment and that migrations 004 and 005 are
// applied, and to report whether the backend connection uses SSL
// (pg_stat_ssl). pool.js forces an ssl option; with pg 8.23.0 and
// pg-connection-string 2.14.0, sslmode=disable in the URL overrides it. If the
// connection still fails, the documented prerequisite is a local PostgreSQL
// with SSL enabled; pool.js is never modified.
// Prints one ASCII-only JSON line per check; never prints the URL, user name
// or database name. Exits non-zero on any failure. Does not load dotenv.
const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'wanderwise-synthetic-disposable';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DATABASE_NAME = /^ww_synth_[a-z0-9_]+$/;
const PG_OVERRIDE = /^PG[A-Z_]*$/;

// Every statement this script sends. SELECT only.
const CHECK_QUERIES = Object.freeze({
  identity: `SELECT current_database() AS database,
       host(inet_server_addr()) AS server_addr,
       shobj_description(d.oid, 'pg_database') AS marker
  FROM pg_database d
  WHERE d.datname = current_database()`,
  schema: `SELECT
    to_regclass('"user"') IS NOT NULL AS has_user,
    EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass('"user"') AND attname = 'email_verified_at' AND NOT attisdropped
    ) AS has_verified_column,
    EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = to_regclass('"user"') AND tgname = 'user_email_change_clears_verification'
    ) AS has_004_trigger,
    to_regclass('email_verification_tokens') IS NOT NULL AS has_tokens,
    to_regclass('email_verification_requests') IS NOT NULL AS has_requests,
    EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = to_regclass('"user"') AND tgname = 'user_email_change_clears_verification_tokens'
    ) AS has_005_trigger`,
  ssl: 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
});

/**
 * @param {unknown} address host(inet_server_addr()), null over a Unix socket
 */
function isLoopbackServerAddress(address) {
  if (address === null || address === undefined) return true;
  if (typeof address !== 'string') return false;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address) || address === '::1';
}

/**
 * Pure validation; no connection, no reads beyond the injected `exists`.
 * @param {{
 *   env: Record<string, string | undefined>,
 *   cwd: string,
 *   exists?: (file: string) => boolean,
 * }} params
 * @returns {{ ok: true, config: { host: string, port: number, user: string,
 *   password: string | undefined, database: string } } | { ok: false, reason: string }}
 */
function validateEnvironment({ env, cwd, exists = fs.existsSync }) {
  if (exists(path.join(cwd, '.env'))) return { ok: false, reason: 'dotenv_file_present' };
  if (Object.keys(env).some((key) => PG_OVERRIDE.test(key) && env[key] !== undefined)) {
    return { ok: false, reason: 'pg_override_set' };
  }
  const raw = env.DATABASE_URL;
  if (typeof raw !== 'string' || raw === '') return { ok: false, reason: 'database_url_missing' };
  if (!raw.startsWith('postgresql://')) return { ok: false, reason: 'scheme_not_postgresql' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'database_url_unparseable' };
  }
  if (url.protocol !== 'postgresql:') return { ok: false, reason: 'scheme_not_postgresql' };
  if (url.hash !== '' || raw.includes('#')) return { ok: false, reason: 'fragment_not_allowed' };
  if (url.search !== '?sslmode=disable') return { ok: false, reason: 'query_not_sslmode_disable' };
  if (!LOOPBACK_HOSTS.has(url.hostname)) return { ok: false, reason: 'host_not_loopback' };
  const database = url.pathname.slice(1);
  if (!DATABASE_NAME.test(database)) return { ok: false, reason: 'database_not_synthetic' };
  if (url.username === '') return { ok: false, reason: 'user_missing' };
  let user;
  let password;
  try {
    user = decodeURIComponent(url.username);
    password = url.password === '' ? undefined : decodeURIComponent(url.password);
  } catch {
    return { ok: false, reason: 'database_url_unparseable' };
  }
  const port = url.port === '' ? 5432 : Number(url.port);
  const host = url.hostname === '[::1]' ? '::1' : url.hostname;
  return { ok: true, config: { host, port, user, password, database } };
}

/**
 * @param {{
 *   env: Record<string, string | undefined>,
 *   cwd: string,
 *   write?: (line: string) => void,
 *   connect?: (config: object) => Promise<{ query: Function, end: Function }>,
 * }} params
 * @returns {Promise<number>} exit code
 */
async function run({ env, cwd, write = (line) => console.log(line), connect }) {
  const report = (check, ok, detail) => write(JSON.stringify({ check, ok, detail }));
  const checked = validateEnvironment({ env, cwd });
  if (!checked.ok) {
    report('environment', false, checked.reason);
    return 1;
  }
  report('environment', true, null);

  // The default connects through pool.js, which reads process.env.DATABASE_URL,
  // so it is only used when that is the URL that was just validated.
  if (!connect && env.DATABASE_URL !== process.env.DATABASE_URL) {
    report('environment', false, 'env_not_process_env');
    return 1;
  }
  const open =
    connect ??
    (async () => {
      const pool = require(path.join(__dirname, '../server/modules/pool.js'));
      return { query: (text) => pool.query(text), end: () => pool.end() };
    });

  let client;
  try {
    client = await open(checked.config);
    await client.query('SELECT 1');
  } catch {
    // Most likely the server refused the connection, or pool.js's forced ssl
    // option won over sslmode=disable. See docs/email-verification.md.
    report('connect', false, 'connection_failed_see_prerequisites');
    if (client) {
      try {
        await client.end();
      } catch {
        // Closing is best effort.
      }
    }
    return 1;
  }
  try {
    const identity = (await client.query(CHECK_QUERIES.identity)).rows[0] || {};
    if (identity.database !== checked.config.database) {
      report('identity', false, 'database_mismatch');
      return 1;
    }
    if (!isLoopbackServerAddress(identity.server_addr)) {
      report('identity', false, 'server_not_loopback');
      return 1;
    }
    if (identity.marker !== MARKER) {
      report('identity', false, 'marker_missing');
      return 1;
    }
    report('identity', true, null);

    const schema = (await client.query(CHECK_QUERIES.schema)).rows[0] || {};
    const missing = Object.keys(schema).filter((key) => schema[key] !== true);
    if (missing.length > 0) {
      report('schema', false, missing.join(','));
      return 1;
    }
    report('schema', true, null);

    const ssl = (await client.query(CHECK_QUERIES.ssl)).rows[0] || {};
    report('ssl', true, ssl.ssl === true ? 'ssl_in_use' : 'ssl_not_in_use');
    return 0;
  } catch {
    report('query', false, 'query_failed');
    return 1;
  } finally {
    try {
      await client.end();
    } catch {
      // Closing is best effort.
    }
  }
}

if (require.main === module) {
  run({ env: process.env, cwd: process.cwd() })
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.log(JSON.stringify({ check: 'unexpected', ok: false, detail: 'unexpected_error' }));
      process.exitCode = 1;
    });
}

module.exports = {
  MARKER,
  CHECK_QUERIES,
  validateEnvironment,
  isLoopbackServerAddress,
  run,
};
