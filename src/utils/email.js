// Client-side mirror of server/modules/email.js. The server is the source of
// truth; keep these rules in sync with it.

const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_PART_LENGTH = 64;

// Length in characters (Unicode code points), the way PostgreSQL and the
// server count. String.length counts UTF-16 code units, so a character outside
// the Basic Multilingual Plane would count twice. Array.from iterates by code
// point.
export const charLength = (value) => Array.from(value).length;

// Trims and lowercases an email. Returns null for non-string input.
export const normalizeEmail = (value) => {
  if (typeof value !== 'string') {
    return null;
  }
  return value.trim().toLowerCase();
};

// Lengths in characters (see charLength). At most 254 characters, exactly one @, a non-empty local part of at most 64
// characters, a domain containing a dot that does not start or end with a dot,
// and no whitespace.
export const isValidEmail = (value) => {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length === 0 || charLength(value) > MAX_EMAIL_LENGTH) {
    return false;
  }
  if (/\s/.test(value)) {
    return false;
  }

  const parts = value.split('@');
  if (parts.length !== 2) {
    return false;
  }

  const [local, domain] = parts;
  if (local.length === 0 || charLength(local) > MAX_LOCAL_PART_LENGTH) {
    return false;
  }
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) {
    return false;
  }
  return true;
};
