/* global process, URL */
// eslint.config.mjs gives .mjs files no Node globals, so they are declared here.
// Guard for the real-PostgreSQL tests (email-verification.pg.test.mjs).
//
// Reads only WW_PG_TEST_DATABASE_URL. Never DATABASE_URL, never .env.
//
// Before connecting, the URL must be postgresql:// with no query string and
// no fragment, a loopback host (localhost, 127.0.0.1 or [::1]) and a database
// named ww_synth_<lowercase letters, digits, underscores>; and none of PGHOST,
// PGHOSTADDR, PGDATABASE, PGSERVICE, PGSERVICEFILE or PGOPTIONS may be set.
//
// After connecting and before any change, the database must report the same
// name, a loopback server address (or NULL over a Unix socket) and the
// comment 'wanderwise-synthetic-disposable'. Tests then work only inside a
// new schema ww_t_<random hex> (search_path is set on every connection), and
// cleanup drops only that schema.
//
// The PG scenarios run only with WW_PG_TESTS=required, which also turns a
// missing or rejected URL into a load-time failure. Without it the suite is
// skipped, even when a valid URL is present (so the default full run does
// not repeat them).
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const PG_OVERRIDE_VARS = Object.freeze([
  'PGHOST',
  'PGHOSTADDR',
  'PGDATABASE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGOPTIONS',
]);
export const SYNTHETIC_MARKER = 'wanderwise-synthetic-disposable';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DATABASE_NAME = /^ww_synth_[a-z0-9_]+$/;
const SCHEMA_NAME = /^ww_t_[0-9a-f]{16}$/;

/**
 * Pure check of the URL and the PG* variables. Never connects.
 * @param {unknown} raw
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, config: { host: string, port: number, user: string | undefined,
 *   password: string | undefined, database: string } } | { ok: false, reason: string }}
 */
export function validateSyntheticUrl(raw, env) {
  for (const name of PG_OVERRIDE_VARS) {
    if (env[name] !== undefined) return { ok: false, reason: 'pg_override_set' };
  }
  if (typeof raw !== 'string' || raw === '') return { ok: false, reason: 'url_missing' };
  if (!raw.startsWith('postgresql://')) return { ok: false, reason: 'scheme_not_postgresql' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'url_unparseable' };
  }
  if (url.protocol !== 'postgresql:') return { ok: false, reason: 'scheme_not_postgresql' };
  if (raw.includes('?') || url.search !== '') return { ok: false, reason: 'query_not_allowed' };
  if (raw.includes('#') || url.hash !== '') return { ok: false, reason: 'fragment_not_allowed' };
  if (!LOOPBACK_HOSTS.has(url.hostname)) return { ok: false, reason: 'host_not_loopback' };
  const database = url.pathname.slice(1);
  if (!DATABASE_NAME.test(database)) return { ok: false, reason: 'database_not_synthetic' };
  let user;
  let password;
  try {
    user = url.username === '' ? undefined : decodeURIComponent(url.username);
    password = url.password === '' ? undefined : decodeURIComponent(url.password);
  } catch {
    return { ok: false, reason: 'url_unparseable' };
  }
  return {
    ok: true,
    config: {
      host: url.hostname === '[::1]' ? '::1' : url.hostname,
      port: url.port === '' ? 5432 : Number(url.port),
      user,
      password,
      database,
    },
  };
}

/**
 * Decides whether the PG suite runs. Throws (load-time failure) when
 * WW_PG_TESTS=required and the URL is missing or rejected.
 * @param {Record<string, string | undefined>} [env]
 */
export function loadSyntheticPgConfig(env = process.env) {
  const required = env.WW_PG_TESTS === 'required';
  const raw = env.WW_PG_TEST_DATABASE_URL;
  const checked =
    raw === undefined || raw === ''
      ? { ok: false, reason: 'url_missing' }
      : validateSyntheticUrl(raw, env);
  if (!checked.ok) {
    if (required) {
      throw new Error(
        `WW_PG_TESTS=required but WW_PG_TEST_DATABASE_URL was rejected (${checked.reason})`
      );
    }
    return { enabled: false, reason: checked.reason };
  }
  if (!required) return { enabled: false, reason: 'not_required' };
  return { enabled: true, config: checked.config };
}

/**
 * True for a loopback server address, or null (Unix socket).
 * @param {unknown} address
 */
export function isLoopbackServerAddress(address) {
  if (address === null || address === undefined) return true;
  if (typeof address !== 'string') return false;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address) || address === '::1';
}

const IDENTITY_SQL = `SELECT current_database() AS database,
       host(inet_server_addr()) AS server_addr,
       shobj_description(d.oid, 'pg_database') AS marker
  FROM pg_database d
  WHERE d.datname = current_database()`;

async function assertIdentity(client, config) {
  const row = (await client.query(IDENTITY_SQL)).rows[0] || {};
  if (row.database !== config.database) throw new Error('synthetic database name mismatch');
  if (!isLoopbackServerAddress(row.server_addr)) throw new Error('server address is not loopback');
  if (row.marker !== SYNTHETIC_MARKER) throw new Error('synthetic database marker missing');
}

/**
 * Connects, verifies the identity, creates the test schema and returns a
 * pool whose every connection uses it.
 * @param {{ host: string, port: number, user?: string, password?: string,
 *   database: string }} config
 */
export async function openSyntheticPg(config) {
  const pg = require('pg');
  const fields = {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    ssl: false,
  };

  const admin = new pg.Client(fields);
  await admin.connect();
  const schema = `ww_t_${randomBytes(8).toString('hex')}`;
  if (!SCHEMA_NAME.test(schema)) throw new Error('unexpected schema name');
  try {
    await assertIdentity(admin, config);
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }

  const pool = new pg.Pool({ ...fields, max: 16, options: `-c search_path=${schema}` });
  // Idle-client errors (for example a terminated backend) must not crash
  // the test worker.
  pool.on('error', () => {});

  return {
    pool,
    schema,
    // Drops only this run's schema.
    async drop() {
      await pool.end();
      const cleanup = new pg.Client(fields);
      await cleanup.connect();
      try {
        await assertIdentity(cleanup, config);
        await cleanup.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
