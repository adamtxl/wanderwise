// Shared PostgreSQL pool for the app and the session store.
// Bounded configuration lives in pool-config.js (WP-01C).

const pg = require('pg');
const { buildPoolConfig } = require('./pool-config');

const pool = new pg.Pool(buildPoolConfig());

// Idle clients can error asynchronously (database restart, network
// drop, Neon compute suspend). Without a listener, pg rethrows
// that as an uncaught exception and crashes the process. Log a
// generic line only: error objects can contain connection details
// and credentials, which must never reach logs.
pool.on('error', () => {
  console.error('Idle database client error');
});

module.exports = pool;
