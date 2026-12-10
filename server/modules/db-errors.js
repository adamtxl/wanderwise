// Maps Postgres errors to API responses. Unique violations (23505) on the
// user email and username constraints become 409s so that the database, not a
// pre-check, decides duplicates. Everything else is a 500.
//
// The username UNIQUE constraint has two names in practice: user_username_key
// when created from database.sql, and users_username_key on the Neon databases
// (the table was originally named "users"). Both map to USERNAME_TAKEN. Confirm
// the real name during the preflight in docs/user-profile-email.md.

const UNIQUE_VIOLATION = '23505';

const USERNAME_TAKEN = { code: 'USERNAME_TAKEN', message: 'Username already exists' };

const UNIQUE_CONSTRAINT_RESPONSES = {
  user_email_lower_unique: {
    code: 'EMAIL_TAKEN',
    message: 'That email address is already in use',
  },
  user_username_key: USERNAME_TAKEN,
  users_username_key: USERNAME_TAKEN,
};

const safeToken = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_]+$/.test(value) ? value : 'unknown';

// Logs only the error code and constraint name. The pg error message and
// detail can contain the submitted values (for example the email), so they are
// never logged.
const logDbError = (context, err) => {
  const code = safeToken(err && err.code);
  const constraint = safeToken(err && err.constraint);
  console.error(`${context} (code=${code}, constraint=${constraint})`);
};

// Returns { status, body } for the error.
const mapDbError = (err) => {
  if (err && err.code === UNIQUE_VIOLATION) {
    // Own properties only, so inherited names such as 'toString' or
    // 'constructor' never count as one of the two approved constraints.
    const constraint = err.constraint;
    if (
      typeof constraint === 'string' &&
      Object.prototype.hasOwnProperty.call(UNIQUE_CONSTRAINT_RESPONSES, constraint)
    ) {
      return { status: 409, body: { ...UNIQUE_CONSTRAINT_RESPONSES[constraint] } };
    }
  }
  return { status: 500, body: { code: 'SERVER_ERROR', message: 'Something went wrong' } };
};

const sendDbError = (res, err, context) => {
  logDbError(context, err);
  const { status, body } = mapDbError(err);
  return res.status(status).json(body);
};

module.exports = {
  UNIQUE_VIOLATION,
  UNIQUE_CONSTRAINT_RESPONSES,
  logDbError,
  mapDbError,
  sendDbError,
};
