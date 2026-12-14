// WP-01C: bounded PostgreSQL pool configuration.
//
// Pure config builder so limits are unit-testable without opening
// connections. Defaults are sized for the current deployment shape:
// one Fly machine (scale-to-zero, min 0) against Neon. Ten clients
// is ample for this app's query patterns and stays well inside
// Neon connection limits even if a second machine starts during a
// deploy. Every bound can be tuned by environment variable without
// a code change; invalid values fall back to defaults.
//
// connectionTimeoutMillis bounds both new-connection setup and
// waiting to acquire a client from an exhausted pool (pg-pool
// behavior), so a stalled acquisition eventually settles with an
// error instead of queueing forever. That is what lets WP-01B
// health checks recover after a stall.

// Strict complete positive integers within safe bounds only.
// Partial parses ("100oops"), fractions ("1.5"), units ("5s"),
// signs, zero, unsafe integers, and values beyond Node's timer
// range (2^31 - 1 ms) all fall back to the documented default.
const MAX_TIMER_MS = 2147483647;

function boundedInt(value, fallback, max) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

function buildPoolConfig(env = process.env) {
  const bounds = {
    max: boundedInt(env.PGPOOL_MAX, 10, 100),
    idleTimeoutMillis: boundedInt(env.PGPOOL_IDLE_TIMEOUT_MS, 30000, MAX_TIMER_MS),
    connectionTimeoutMillis: boundedInt(env.PGPOOL_CONNECTION_TIMEOUT_MS, 5000, MAX_TIMER_MS),
    keepAlive: true,
  };

  if (env.DATABASE_URL) {
    return {
      ...bounds,
      connectionString: env.DATABASE_URL,
      ssl: {
        // TLS is encrypted but the server certificate is not
        // verified by default, preserving existing behavior.
        // Setting DATABASE_SSL_REJECT_UNAUTHORIZED=true enables
        // certificate verification; that is a production
        // configuration decision to validate against Neon first
        // (see docs/ci-deployment.md).
        rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true',
      },
    };
  }

  return {
    ...bounds,
    host: 'localhost',
    port: 5432,
    database: 'WanderWise',
  };
}

module.exports = { buildPoolConfig };
