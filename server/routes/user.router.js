const express = require('express');
const { rejectUnauthenticated } = require('../modules/authentication-middleware');
const { logDbError, sendDbError } = require('../modules/db-errors');
const { charLength, normalizeEmail, isValidEmail } = require('../modules/email');
const encryptLib = require('../modules/encryption');
const { passwordAttemptLimiter } = require('../modules/password-attempts');
const pool = require('../modules/pool');
const userStrategy = require('../strategies/user.strategy');

const router = express.Router();

const MAX_NAME_LENGTH = 255;

const PROFILE_COLUMNS = 'id, username, first_name, last_name, email, email_verified_at';

// Builds the profile response field by field so new or sensitive columns
// (password, admin, date_created) never leak through.
const toProfile = (row) => ({
  id: row.id,
  username: row.username,
  first_name: row.first_name ?? null,
  last_name: row.last_name ?? null,
  email: row.email ?? null,
  email_verified: row.email_verified_at != null,
});

const errorBody = (code, message) => ({ code, message });

// Returns { ok: true, value } with a trimmed string or null, or { ok: false }.
const parseName = (value) => {
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return { ok: false };
  }
  const trimmed = value.trim();
  // Characters, as PostgreSQL counts varchar(255), not UTF-16 code units.
  if (charLength(trimmed) > MAX_NAME_LENGTH) {
    return { ok: false };
  }
  return { ok: true, value: trimmed === '' ? null : trimmed };
};

// Handles Ajax request for user information if user is authenticated
router.get('/', rejectUnauthenticated, (req, res) => {
  // Allowlist of fields from the session user. Never send the whole object.
  const user = req.user;
  res.send({
    id: user.id,
    username: user.username,
    first_name: user.first_name ?? null,
    last_name: user.last_name ?? null,
    email: user.email ?? null,
    email_verified: user.email_verified_at != null,
    admin: user.admin === true,
  });
});

// Profile of the logged-in user. Always scoped by req.user.id.
router.get('/profile', rejectUnauthenticated, async (req, res) => {
  try {
    const result = await pool.query(`SELECT ${PROFILE_COLUMNS} FROM "user" WHERE id = $1`, [
      req.user.id,
    ]);
    if (result.rows.length === 0) {
      return res.status(404).json(errorBody('NOT_FOUND', 'Profile not found'));
    }
    res.status(200).json(toProfile(result.rows[0]));
  } catch (err) {
    logDbError('Profile fetch failed', err);
    res.status(500).json(errorBody('SERVER_ERROR', 'Something went wrong'));
  }
});

// A shared browser cookie can change accounts while this tab still shows the
// previous profile. The header is a precondition only. SQL always uses req.user.id.
function requireExpectedAccount(req, res, next) {
  const expected = req.get('X-Expected-User-Id');
  if (expected === undefined) {
    return res
      .status(428)
      .json(errorBody('ACCOUNT_REQUIRED', 'Reload your profile before saving.'));
  }
  if (expected !== String(req.user.id)) {
    return res.status(412).json(errorBody('ACCOUNT_CHANGED', 'The signed-in account has changed.'));
  }
  next();
}

// Updates first and last name only. Other body fields are ignored.
router.put('/profile', rejectUnauthenticated, requireExpectedAccount, async (req, res) => {
  const body = req.body || {};
  const firstName = parseName(body.first_name);
  const lastName = parseName(body.last_name);
  if (!firstName.ok || !lastName.ok) {
    const message = `Names must be text of at most ${MAX_NAME_LENGTH} characters`;
    return res.status(400).json(errorBody('INVALID_NAME', message));
  }

  try {
    const updated = await pool.query(
      `UPDATE "user" SET first_name = $2, last_name = $3 WHERE id = $1 RETURNING id`,
      [req.user.id, firstName.value, lastName.value]
    );
    if (updated.rows.length === 0) {
      return res.status(404).json(errorBody('NOT_FOUND', 'Profile not found'));
    }

    const result = await pool.query(`SELECT ${PROFILE_COLUMNS} FROM "user" WHERE id = $1`, [
      req.user.id,
    ]);
    if (result.rows.length === 0) {
      return res.status(404).json(errorBody('NOT_FOUND', 'Profile not found'));
    }
    res.status(200).json(toProfile(result.rows[0]));
  } catch (err) {
    logDbError('Profile name update failed', err);
    res.status(500).json(errorBody('SERVER_ERROR', 'Something went wrong'));
  }
});

// Adds, changes or removes the email of the logged-in user. Requires the
// current password. Attempts are limited per user (see password-attempts.js).
router.put('/profile/email', rejectUnauthenticated, requireExpectedAccount, async (req, res) => {
  const body = req.body || {};
  const userId = req.user.id;

  // (1) Current password is required: missing or not a string is a 400. An
  // empty string is a supplied (wrong) password and is counted like any other.
  const currentPassword = body.currentPassword;
  if (typeof currentPassword !== 'string') {
    return res
      .status(400)
      .json(errorBody('CURRENT_PASSWORD_REQUIRED', 'Enter your current password'));
  }

  // (2) Null, empty or whitespace-only email means remove it.
  let email;
  if (body.email === null || (typeof body.email === 'string' && body.email.trim() === '')) {
    email = null;
  } else {
    email = normalizeEmail(body.email);
    if (!email || !isValidEmail(email)) {
      return res.status(400).json(errorBody('INVALID_EMAIL', 'Enter a valid email address'));
    }
  }

  // (3) Take a limiter slot synchronously, before any await, so simultaneous
  // requests are counted before any of them reaches the password check.
  const attempt = passwordAttemptLimiter.tryAcquire(userId);
  if (!attempt.ok) {
    res.set('Retry-After', String(attempt.retryAfterSeconds));
    return res
      .status(429)
      .json(errorBody('TOO_MANY_ATTEMPTS', 'Too many attempts. Please try again later.'));
  }

  // (4) Read the stored hash. A failure here is not the user's fault, so the
  // slot is given back. The ticket ties the release to this attempt's entry, so
  // a late release cannot free a slot in a newer window.
  const { ticket } = attempt;
  let hash;
  try {
    const result = await pool.query('SELECT password FROM "user" WHERE id = $1', [userId]);
    hash = result.rows[0] && result.rows[0].password;
    if (typeof hash !== 'string') {
      passwordAttemptLimiter.release(userId, ticket);
      return res.status(500).json(errorBody('SERVER_ERROR', 'Something went wrong'));
    }
  } catch (err) {
    passwordAttemptLimiter.release(userId, ticket);
    logDbError('Profile email password lookup failed', err);
    return res.status(500).json(errorBody('SERVER_ERROR', 'Something went wrong'));
  }

  try {
    // (5) Wrong password keeps the counted slot. The session stays logged in.
    if (!encryptLib.comparePassword(currentPassword, hash)) {
      return res
        .status(403)
        .json(errorBody('INVALID_PASSWORD', 'Your current password is incorrect'));
    }

    // (6) Correct password: reset attempts and update in one statement. The
    // database trigger also clears email_verified_at whenever email changes.
    // $2 is used twice, so both uses carry the same explicit type. Without the
    // casts PostgreSQL infers varchar for the SET and text for the comparison
    // and rejects the statement (42P08).
    passwordAttemptLimiter.recordSuccess(userId, ticket);

    const result = await pool.query(
      `UPDATE "user"
       SET email = $2::varchar,
           email_verified_at = CASE WHEN email IS NOT DISTINCT FROM $2::varchar THEN email_verified_at ELSE NULL END
       WHERE id = $1
       RETURNING ${PROFILE_COLUMNS}`,
      [userId, email]
    );
    if (result.rows.length === 0) {
      return res.status(404).json(errorBody('NOT_FOUND', 'Profile not found'));
    }
    res.status(200).json(toProfile(result.rows[0]));
  } catch (err) {
    return sendDbError(res, err, 'Profile email update failed');
  }
});

// Handles POST request with new user data
// The only thing different from this and every other post we've seen
// is that the password gets encrypted before being inserted
router.post('/register', async (req, res, next) => {
  const body = req.body || {};
  const email = normalizeEmail(body.email);
  if (!email || !isValidEmail(email)) {
    return res.status(400).json(errorBody('INVALID_EMAIL', 'Enter a valid email address'));
  }

  const username = body.username;
  const first_name = body.first_name;
  const last_name = body.last_name;

  const checkUsernameQuery = `SELECT id FROM "user" WHERE username = $1`;
  const queryText = `INSERT INTO "user" (username, password, first_name, last_name, email)
    VALUES ($1, $2, $3, $4, $5) RETURNING id`;

  try {
    const result = await pool.query(checkUsernameQuery, [username]);
    if (result.rows.length > 0) {
      return res.status(409).json(errorBody('USERNAME_TAKEN', 'Username already exists'));
    }

    const password = encryptLib.encryptPassword(body.password);
    // A simultaneous registration can still take the username or email after
    // the pre-check; the unique constraints decide and map to 409.
    await pool.query(queryText, [username, password, first_name, last_name, email]);
    res.sendStatus(201);
  } catch (err) {
    return sendDbError(res, err, 'User registration failed');
  }
});
// Handles login form authenticate/login POST
// userStrategy.authenticate('local') is middleware that we run on this route
// this middleware will run our POST if successful
// this middleware will send a 404 if not successful
router.post('/login', userStrategy.authenticate('local'), (req, res) => {
  res.sendStatus(200);
});

// clear all server session information about this user
router.post('/logout', (req, res, next) => {
  // Use passport's built-in method to log out the user
  req.logout((err) => {
    if (err) {
      return next(err);
    }
    res.sendStatus(200);
  });
});

module.exports = router;
