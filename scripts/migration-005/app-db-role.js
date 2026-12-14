// @ts-check
// Reports the database role the application actually connects as (migration
// 005 runbook, step "Establish the application role"). Read only: one SELECT.
//
// Run it where the application runs, so it uses the application's own
// DATABASE_URL and connection path (server/modules/pool.js):
//
//   fly ssh console -a wanderwise-at -C "node /app/scripts/migration-005/app-db-role.js"
//
// Prints one JSON line with role and database names only. It never prints the
// connection string, host, user name from the URL, password or any error
// detail (error objects can contain connection details).
// Exit codes: 0 reported, 1 query failed, 2 DATABASE_URL not set.

/**
 * @param {{ query: (text: string) => Promise<{ rows: Array<Record<string, unknown>> }> }} pool
 */
async function describeAppRole(pool) {
  const { rows } = await pool.query(
    `SELECT current_user AS app_role,
            session_user AS session_role,
            current_database() AS database,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`
  );
  const row = rows[0] || {};
  return {
    app_role: String(row.app_role),
    session_role: String(row.session_role),
    database: String(row.database),
    superuser: row.superuser === true,
  };
}

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   loadPool?: () => { query: Function, end: () => Promise<void> },
 *   out?: (line: string) => void,
 * }} [options]
 * @returns {Promise<number>} exit code
 */
async function main({
  env = process.env,
  loadPool = () => require('../../server/modules/pool'),
  out = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  if (!env.DATABASE_URL) {
    out(JSON.stringify({ ok: false, error: 'DATABASE_URL is not set in this environment' }));
    return 2;
  }
  const pool = loadPool();
  try {
    const role = await describeAppRole(/** @type {any} */ (pool));
    out(JSON.stringify({ ok: true, ...role }));
    return 0;
  } catch {
    out(JSON.stringify({ ok: false, error: 'database query failed' }));
    return 1;
  } finally {
    await Promise.resolve()
      .then(() => pool.end())
      .catch(() => {});
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = { describeAppRole, main };
