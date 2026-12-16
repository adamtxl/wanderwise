// Email verification tokens (WW-02B.2). See docs/email-verification.md.
//
// The database is always passed in by the caller (a pg Pool, or a test
// double with the same query/connect interface). This module loads neither
// server/modules/pool.js nor anything in server/email.
//
// Tokens: crypto.randomBytes(32) as base64url without padding (43
// characters). Only sha256(token) is stored, in
// email_verification_tokens.token_hash. The raw token exists only in memory,
// long enough to build the emailed link.
//
// Lock order, everywhere: the "user" row first (SELECT ... FOR UPDATE), then
// token or request rows. The only exception is sweepExpired, which locks
// only token and request rows and uses SKIP LOCKED, so it never waits on
// them.

const { createHash, randomBytes } = require('node:crypto');

const TOKEN_BYTES = 32;
const TOKEN_TTL_MINUTES = 30;
const REQUEST_COOLDOWN_SECONDS = 60;
const REQUESTS_PER_HOUR = 5;
const SWEEP_BATCH = 100;

// 43 base64url characters. 32 bytes leave 4 spare bits in the last
// character, so only the 16 characters whose low 4 bits are zero can end a
// canonical token.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

// Every statement this module sends. Exported so tests can recognize them.
const SQL = Object.freeze({
  begin: 'BEGIN',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  lockTimeout: "SET LOCAL lock_timeout = '5s'",
  // Issuance.
  lockUserForIssue: 'SELECT email, email_verified_at FROM "user" WHERE id = $1 FOR UPDATE',
  // t, read once, as exact UTC text with all six fractional digits. It goes
  // back to PostgreSQL unchanged as $2::timestamptz, so every comparison and
  // write uses the database value to the microsecond. It is never parsed in
  // JavaScript: a Date keeps only milliseconds.
  clock: `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,
  deleteOldRequests: `DELETE FROM email_verification_requests
    WHERE user_id = $1 AND requested_at <= $2::timestamptz - interval '1 hour'`,
  // Both limit decisions are made here, in database time. JavaScript only
  // clamps the whole-second waits (A-11).
  countRequests: `SELECT count(*)::int AS count,
      coalesce(max(requested_at) > $2::timestamptz - interval '60 seconds', false) AS cooling_down,
      ceil(extract(epoch FROM max(requested_at) + interval '60 seconds' - $2::timestamptz))::int
        AS cooldown_seconds,
      ceil(extract(epoch FROM min(requested_at) + interval '1 hour' - $2::timestamptz))::int
        AS window_seconds
    FROM email_verification_requests
    WHERE user_id = $1
      AND requested_at > $2::timestamptz - interval '1 hour'
      AND requested_at <= $2::timestamptz`,
  insertRequest:
    'INSERT INTO email_verification_requests (user_id, requested_at) VALUES ($1, $2::timestamptz)',
  upsertToken: `INSERT INTO email_verification_tokens (user_id, token_hash, email, created_at, expires_at)
    VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '30 minutes')
    ON CONFLICT (user_id) DO UPDATE SET
      token_hash = EXCLUDED.token_hash,
      email = EXCLUDED.email,
      created_at = EXCLUDED.created_at,
      expires_at = EXCLUDED.expires_at`,
  // Compensation after a definite send failure.
  lockUserForCompensation: 'SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE',
  deleteIssuedToken: 'DELETE FROM email_verification_tokens WHERE user_id = $1 AND token_hash = $2',
  // Redemption.
  findToken: 'SELECT user_id FROM email_verification_tokens WHERE token_hash = $1',
  lockUserForRedeem: 'SELECT email FROM "user" WHERE id = $1 FOR UPDATE',
  consumeToken: `DELETE FROM email_verification_tokens
    WHERE user_id = $1 AND token_hash = $2
    RETURNING email, clock_timestamp() < expires_at AS live`,
  markVerified: `UPDATE "user" SET email_verified_at = COALESCE(email_verified_at, clock_timestamp())
    WHERE id = $1 AND email = $2`,
  // Sweep.
  sweepStatementTimeout: "SET LOCAL statement_timeout = '2s'",
  sweepLockTimeout: "SET LOCAL lock_timeout = '500ms'",
  sweepRequests: `DELETE FROM email_verification_requests
    WHERE id IN (
      SELECT id FROM email_verification_requests
      WHERE requested_at < now() - interval '2 hours'
      ORDER BY requested_at
      LIMIT ${SWEEP_BATCH}
      FOR UPDATE SKIP LOCKED
    )`,
  sweepTokens: `DELETE FROM email_verification_tokens
    WHERE user_id IN (
      SELECT user_id FROM email_verification_tokens
      WHERE expires_at < now()
      ORDER BY expires_at
      LIMIT ${SWEEP_BATCH}
      FOR UPDATE SKIP LOCKED
    )`,
});

/**
 * A new random token and its hash.
 * @returns {{ token: string, tokenHash: Buffer }}
 */
function generateToken() {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

/**
 * True only for a string that this module could have issued: 43 base64url
 * characters with a canonical last character, unchanged by a decode and
 * re-encode.
 * @param {unknown} value
 * @returns {value is string}
 */
function isCanonicalToken(value) {
  return (
    typeof value === 'string' &&
    TOKEN_PATTERN.test(value) &&
    Buffer.from(value, 'base64url').toString('base64url') === value
  );
}

/**
 * sha256 of the token's ASCII bytes, as a 32-byte Buffer (bytea).
 * @param {string} token
 * @returns {Buffer}
 */
function hashToken(token) {
  return createHash('sha256').update(token, 'ascii').digest();
}

/**
 * Checks out one client, runs BEGIN, then body(client). The body ends the
 * transaction itself (COMMIT or ROLLBACK) on every normal path. If anything
 * throws, the transaction is rolled back and the error rethrown. The client
 * is always released before this returns; if even the rollback failed, it is
 * discarded instead of going back to the pool in an unknown state.
 * @template T
 * @param {{ connect: () => Promise<any> }} db
 * @param {(client: any) => Promise<T>} body
 * @returns {Promise<T>}
 */
async function inTransaction(db, body) {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query(SQL.begin);
    return await body(client);
  } catch (err) {
    try {
      await client.query(SQL.rollback);
    } catch {
      discard = true;
    }
    throw err;
  } finally {
    if (discard) {
      client.release(true);
    } else {
      client.release();
    }
  }
}

/**
 * Seconds until a new request would be allowed (A-11). Every input comes
 * from countRequests, which compares timestamps in PostgreSQL; this only
 * applies the count limit and clamps the whole-second waits.
 * @param {{
 *   count: number,
 *   coolingDown: boolean,
 *   cooldownSeconds: number | null,
 *   windowSeconds: number | null,
 * }} window
 * @returns {number} 0 when allowed
 */
function retryAfterFor({ count, coolingDown, cooldownSeconds, windowSeconds }) {
  const clamp = (value, max) =>
    Math.min(max, Math.max(1, Number.isFinite(value) ? Math.trunc(value) : max));
  let wait = 0;
  if (coolingDown === true) {
    wait = Math.max(wait, clamp(cooldownSeconds, REQUEST_COOLDOWN_SECONDS));
  }
  if (count >= REQUESTS_PER_HOUR) {
    wait = Math.max(wait, clamp(windowSeconds, 3600));
  }
  return wait;
}

const toNumberOrNull = (value) => (value === null || value === undefined ? null : Number(value));

/**
 * Issuance, steps (3) to (5) of docs/email-verification.md. Runs one
 * transaction and releases its client before returning, so the caller can
 * send the email with nothing held.
 *
 * @param {{ connect: () => Promise<any> }} db
 * @param {number} userId
 * @param {{ normalizeRecipient: (email: string) => string | null }} options
 *   the strict recipient check (normalizeAddress from the email service)
 * @returns {Promise<
 *   | { outcome: 'not_found' | 'email_required' | 'already_verified' | 'email_unsupported' }
 *   | { outcome: 'rate_limited', retryAfterSeconds: number }
 *   | { outcome: 'issued', token: string, tokenHash: Buffer, recipient: string }
 * >}
 */
async function beginIssuance(db, userId, { normalizeRecipient }) {
  return inTransaction(db, async (client) => {
    await client.query(SQL.lockTimeout);
    const user = await client.query(SQL.lockUserForIssue, [userId]);
    if (user.rows.length === 0) {
      await client.query(SQL.rollback);
      return { outcome: 'not_found' };
    }
    const { email, email_verified_at: verifiedAt } = user.rows[0];
    if (email === null || email === undefined) {
      await client.query(SQL.rollback);
      return { outcome: 'email_required' };
    }
    if (verifiedAt !== null && verifiedAt !== undefined) {
      await client.query(SQL.rollback);
      return { outcome: 'already_verified' };
    }
    const recipient = typeof email === 'string' ? normalizeRecipient(email) : null;
    if (recipient === null) {
      await client.query(SQL.rollback);
      return { outcome: 'email_unsupported' };
    }

    // Database time, read once and used for every comparison and write. It
    // stays an opaque string here.
    const clock = await client.query(SQL.clock);
    const t = clock.rows[0].t;
    if (typeof t !== 'string') throw new TypeError('database clock must be text');
    await client.query(SQL.deleteOldRequests, [userId, t]);
    const counted = await client.query(SQL.countRequests, [userId, t]);
    const row = counted.rows[0] || {};
    const retryAfterSeconds = retryAfterFor({
      count: Number(row.count) || 0,
      coolingDown: row.cooling_down === true,
      cooldownSeconds: toNumberOrNull(row.cooldown_seconds),
      windowSeconds: toNumberOrNull(row.window_seconds),
    });
    if (retryAfterSeconds > 0) {
      // Nothing is written, not even the old-row cleanup.
      await client.query(SQL.rollback);
      return { outcome: 'rate_limited', retryAfterSeconds };
    }

    const { token, tokenHash } = generateToken();
    await client.query(SQL.insertRequest, [userId, t]);
    await client.query(SQL.upsertToken, [userId, tokenHash, email, t]);
    await client.query(SQL.commit);
    return { outcome: 'issued', token, tokenHash, recipient };
  });
}

/**
 * Compensation after a definite send failure: deletes the token issued by
 * this request, and only that token. A newer token (a later request replaced
 * it) has a different hash and is never touched. Rejects on any database
 * error after rolling back; the caller logs it and keeps its response.
 *
 * @param {{ connect: () => Promise<any> }} db
 * @param {number} userId
 * @param {Buffer} tokenHash
 */
async function deleteIssuedToken(db, userId, tokenHash) {
  await inTransaction(db, async (client) => {
    await client.query(SQL.lockUserForCompensation, [userId]);
    await client.query(SQL.deleteIssuedToken, [userId, tokenHash]);
    await client.query(SQL.commit);
  });
}

/**
 * Redemption, steps (4) to (8) of docs/email-verification.md. The token must
 * already have passed isCanonicalToken.
 *
 * Any error after BEGIN rolls back, so a token is never consumed without the
 * verification update. Only the token's own user row can change.
 *
 * @param {{ query: Function, connect: () => Promise<any> }} db
 * @param {string} token
 * @returns {Promise<{ outcome: 'verified' } | { outcome: 'invalid' } | { outcome: 'update_mismatch' }>}
 */
async function redeemToken(db, token) {
  const tokenHash = hashToken(token);

  // Not authoritative: it only finds which user row to lock.
  const found = await db.query(SQL.findToken, [tokenHash]);
  if (found.rows.length === 0) return { outcome: 'invalid' };
  const userId = found.rows[0].user_id;

  return inTransaction(db, async (client) => {
    await client.query(SQL.lockTimeout);
    const user = await client.query(SQL.lockUserForRedeem, [userId]);
    if (user.rows.length === 0) {
      await client.query(SQL.rollback);
      return { outcome: 'invalid' };
    }
    const userEmail = user.rows[0].email;

    const consumed = await client.query(SQL.consumeToken, [userId, tokenHash]);
    if (consumed.rows.length === 0) {
      // Consumed or replaced while this request waited for the lock.
      await client.query(SQL.rollback);
      return { outcome: 'invalid' };
    }
    const { email: tokenEmail, live } = consumed.rows[0];

    // IS DISTINCT FROM: a removed (NULL) or changed email never matches.
    if (live !== true || userEmail === null || userEmail !== tokenEmail) {
      // Keep the deletion: an expired or stale token is spent.
      await client.query(SQL.commit);
      return { outcome: 'invalid' };
    }

    const updated = await client.query(SQL.markVerified, [userId, tokenEmail]);
    if (updated.rowCount !== 1) {
      await client.query(SQL.rollback);
      return { outcome: 'update_mismatch' };
    }
    await client.query(SQL.commit);
    return { outcome: 'verified' };
  });
}

/**
 * One bounded cleanup pass (growth control, not prompt removal): at most
 * SWEEP_BATCH request rows older than two hours and at most SWEEP_BATCH
 * expired token rows, in one short transaction. Rows locked by a live
 * request are skipped. Rejects on error after rolling back.
 *
 * @param {{ connect: () => Promise<any> }} db
 */
async function sweepExpired(db) {
  await inTransaction(db, async (client) => {
    await client.query(SQL.sweepStatementTimeout);
    await client.query(SQL.sweepLockTimeout);
    await client.query(SQL.sweepRequests);
    await client.query(SQL.sweepTokens);
    await client.query(SQL.commit);
  });
}

module.exports = {
  TOKEN_BYTES,
  TOKEN_TTL_MINUTES,
  REQUEST_COOLDOWN_SECONDS,
  REQUESTS_PER_HOUR,
  SWEEP_BATCH,
  SQL,
  generateToken,
  isCanonicalToken,
  hashToken,
  retryAfterFor,
  beginIssuance,
  deleteIssuedToken,
  redeemToken,
  sweepExpired,
};
