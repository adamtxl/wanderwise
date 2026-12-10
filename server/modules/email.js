// Email helpers shared by registration and the profile routes.
// src/utils/email.js mirrors these rules for client-side checks; keep them in sync.

const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_PART_LENGTH = 64;

// Length in characters (Unicode code points), which is how PostgreSQL counts
// varchar(n) and length(). String.length counts UTF-16 code units, so a
// character outside the Basic Multilingual Plane would count twice.
// Array.from iterates a string by code point.
const charLength = (value) => Array.from(value).length;

// Trims and lowercases an email. Returns null for non-string input so callers
// treat it as invalid rather than coercing it.
const normalizeEmail = (value) => {
  if (typeof value !== 'string') {
    return null;
  }
  return value.trim().toLowerCase();
};

// Basic format check (lengths in characters, see charLength): at most 254 characters, exactly one @, a non-empty local
// part of at most 64 characters, a domain containing a dot that does not start
// or end with a dot, and no whitespace anywhere.
const isValidEmail = (value) => {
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

module.exports = {
  MAX_EMAIL_LENGTH,
  MAX_LOCAL_PART_LENGTH,
  charLength,
  normalizeEmail,
  isValidEmail,
};
