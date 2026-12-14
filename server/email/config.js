// @ts-check
// Reads transactional email configuration from the environment. Read lazily on
// every send (like server/ai/aiClient.js), so nothing here runs at require
// time. Never returns or logs the values it rejects.
const { charLength, normalizeEmail, isValidEmail } = require('../modules/email');

/** @typedef {'resend' | 'log' | 'disabled'} EmailMode */

/**
 * @typedef {{
 *   ok: true,
 *   mode: 'resend' | 'log',
 *   apiKey: string,
 *   from: string,
 *   replyTo: string | null,
 *   allowlist: string[],
 * }} EmailConfig
 */

/**
 * @typedef {{
 *   ok: false,
 *   mode: EmailMode,
 *   code: 'not_configured' | 'invalid_config',
 * }} EmailConfigError
 */

const CONFIG_KEYS = [
  'EMAIL_DELIVERY',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'EMAIL_REPLY_TO',
  'EMAIL_DEV_ALLOWED_RECIPIENTS',
];

// Checked for CR and LF only. NODE_ENV is not an email setting, but it decides
// the production checks, so 'production\n' must not slip past them.
const LINE_BREAK_KEYS = [...CONFIG_KEYS, 'NODE_ENV'];

const LINE_BREAK = /[\r\n]/;
// RFC 5322 specials that cannot appear in an unquoted bare address. Checked
// on top of isValidEmail, which allows them.
const ADDRESS_SPECIALS = /[<>()[\]\\,;:"]/;
// Characters never allowed in an address: controls (Cc), format characters
// such as bidi controls and zero-width spaces (Cf), lone surrogates (Cs),
// line and paragraph separators (Zl, Zp) and any space separator other than
// U+0020 (no-break, en, em, ideographic ... spaces).
const UNSAFE_IN_ADDRESS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[^\P{Zs} ]/u;
// The same set for display names, except that ZERO WIDTH NON-JOINER and
// ZERO WIDTH JOINER (U+200C, U+200D) are allowed: Persian and Indic names and
// emoji sequences need them. Bidi controls are still rejected.
const UNSAFE_IN_NAME = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|[^\P{Zs} ]|[^\P{Cf}\u200c\u200d]/u;
// RESEND_API_KEY: printable, non-whitespace ASCII only (U+0021..U+007E).
const API_KEY = /^[\x21-\x7e]+$/;

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} key
 * @returns {string | undefined} undefined when unset or empty
 */
function read(env, key) {
  const value = env[key];
  if (typeof value !== 'string' || value === '') {
    return undefined;
  }
  return value;
}

/**
 * The raw delivery mode, exactly as set (never trimmed). undefined only when
 * the variable is unset; an explicitly empty value is returned as ''. Used by
 * the service for the test-mode hard stop, which must run before full config
 * validation.
 * @param {Record<string, string | undefined>} env
 * @returns {string | undefined}
 */
function readDeliveryMode(env) {
  const value = env.EMAIL_DELIVERY;
  return typeof value === 'string' ? value : undefined;
}

/**
 * True when every dot-separated component of the unquoted local part and of
 * the domain is non-empty: no leading or trailing dot and no '..' on either
 * side of the '@'. Expects exactly one '@' (isValidEmail checks that first).
 * @param {string} value
 */
function hasNoEmptyComponents(value) {
  const at = value.indexOf('@');
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  return ![local, domain].some((part) => part.split('.').some((component) => component === ''));
}

/**
 * A bare mailbox address: passes the shared isValidEmail check, has no empty
 * dot-separated component in the local part or the domain
 * (hasNoEmptyComponents), and holds no angle brackets, other address
 * specials, control, format, separator or lone surrogate characters
 * (UNSAFE_IN_ADDRESS).
 * @param {string} value
 */
function isBareAddress(value) {
  return (
    isValidEmail(value) &&
    hasNoEmptyComponents(value) &&
    !ADDRESS_SPECIALS.test(value) &&
    !UNSAFE_IN_ADDRESS.test(value)
  );
}

/**
 * The one recipient check, shared by sendEmail's `to`, every
 * EMAIL_DEV_ALLOWED_RECIPIENTS entry and EMAIL_SMOKE_TO. The raw value is
 * checked first, so a CR, LF, tab or other control character is rejected
 * rather than trimmed away. Then surrounding U+0020 spaces are trimmed and
 * the value is lowercased (normalizeEmail), and the result must be a bare
 * address. Display names, angle brackets, lists and quoted local parts are
 * rejected.
 * @param {unknown} value
 * @returns {string | null} the normalized address, or null when malformed
 */
function normalizeAddress(value) {
  if (typeof value !== 'string' || UNSAFE_IN_ADDRESS.test(value)) {
    return null;
  }
  const normalized = normalizeEmail(value);
  return typeof normalized === 'string' && isBareAddress(normalized) ? normalized : null;
}

/**
 * Parses EMAIL_DEV_ALLOWED_RECIPIENTS. Entries that are empty or only U+0020
 * spaces are skipped, so an unset, empty or all-commas list allows nobody.
 * Any other entry must pass normalizeAddress.
 * @param {string | undefined} raw
 * @returns {string[] | null} null when any nonempty entry is malformed
 */
function parseAllowlist(raw) {
  /** @type {string[]} */
  const allowlist = [];
  for (const entry of (raw ?? '').split(',')) {
    if (/^ *$/.test(entry)) continue;
    const address = normalizeAddress(entry);
    if (address === null) return null;
    allowlist.push(address);
  }
  return allowlist;
}

// RFC 5322 atext, plus any non-ASCII character (RFC 6532). Controls, format
// characters, lone surrogates and non-U+0020 separators were rejected before
// parsing (UNSAFE_IN_NAME).
const ATEXT = /[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~\u00a0-\uffff]/;

/**
 * Reads an RFC 5322 quoted-string that starts at value[start] (a '"').
 * Inside it: printable characters except '"' and '\', or a backslash pair.
 * @param {string} value
 * @param {number} start
 * @returns {number} the index just past the closing quote, or -1 if malformed
 */
function readQuoted(value, start) {
  let i = start + 1;
  while (i < value.length) {
    const ch = value[i];
    if (ch === '"') {
      return i + 1;
    }
    if (ch === '\\') {
      if (i + 1 >= value.length) return -1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return -1;
}

/**
 * One addr-spec: a bare address (isBareAddress), or a quoted local part
 * ("john doe"@example.com) followed by a domain that a bare address would
 * accept (so empty domain labels are rejected; the quoted local part itself
 * is not split on dots). Same length limits as isValidEmail.
 * @param {string} value
 */
function isAddrSpec(value) {
  if (UNSAFE_IN_ADDRESS.test(value)) {
    return false;
  }
  if (!value.startsWith('"')) {
    return isBareAddress(value);
  }
  const end = readQuoted(value, 0);
  if (end < 0 || value[end] !== '@') {
    return false;
  }
  const local = value.slice(0, end);
  const domain = value.slice(end + 1);
  return (
    local.length > 2 &&
    charLength(local) <= 64 &&
    charLength(value) <= 254 &&
    isBareAddress(`x@${domain}`)
  );
}

/**
 * Accepts exactly one mailbox: an addr-spec, or 'Display Name <addr-spec>'.
 * Deliberately conservative, not the full RFC 5322 grammar.
 *
 * The display name is one or more words separated by U+0020 spaces. A word
 * is either an atom (atext and non-ASCII characters; a '.' is allowed after
 * the first character, RFC 5322 obs-phrase, as in 'J. Smith') or a
 * quoted-string. A quoted-string must be separated from the word before and
 * after it by a space (or be followed directly by '<'), so 'Wander"Wise"' and
 * '"a""b"' are rejected. Any other special (',', ';', '@', '<', ':', '(' ...)
 * outside quotes is rejected, so a list of mailboxes or a stray quote never
 * passes. Controls, bidi and other format characters (except ZWNJ/ZWJ), lone
 * surrogates and non-U+0020 separators are rejected anywhere
 * (UNSAFE_IN_NAME), and addresses are held to UNSAFE_IN_ADDRESS.
 * Returns the value unchanged, or null when malformed.
 * @param {string} value
 * @returns {string | null}
 */
function parseFrom(value) {
  if (UNSAFE_IN_NAME.test(value)) {
    return null;
  }
  if (isAddrSpec(value)) {
    return value;
  }
  if (!value.endsWith('>')) {
    return null;
  }

  let i = 0;
  let hasName = false;
  /** @type {'start' | 'space' | 'atom' | 'quoted'} */
  let previous = 'start';
  while (i < value.length && value[i] !== '<') {
    const ch = value[i];
    if (ch === ' ') {
      // No leading space; spaces between words and before '<' are fine.
      if (previous === 'start') return null;
      previous = 'space';
      i += 1;
    } else if (ch === '"') {
      // A quoted word must start a word, not continue one.
      if (previous === 'atom' || previous === 'quoted') return null;
      const end = readQuoted(value, i);
      if (end < 0) return null;
      if (end - i > 2) hasName = true;
      previous = 'quoted';
      i = end;
    } else if (ATEXT.test(ch) || (ch === '.' && previous !== 'start')) {
      // Nothing may follow a closing quote directly except a space or '<'.
      if (previous === 'quoted') return null;
      hasName = true;
      previous = 'atom';
      i += 1;
    } else {
      return null;
    }
  }
  if (!hasName || value[i] !== '<') {
    return null;
  }
  return isAddrSpec(value.slice(i + 1, -1)) ? value : null;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {EmailConfig | EmailConfigError}
 */
function readEmailConfig(env = process.env) {
  // Raw values are checked for line breaks before anything else, including
  // mode dispatch, so 'disabled\n' is invalid_config, not not_configured.
  for (const key of LINE_BREAK_KEYS) {
    const value = read(env, key);
    if (value !== undefined && LINE_BREAK.test(value)) {
      return { ok: false, mode: 'disabled', code: 'invalid_config' };
    }
  }

  // Exact match only: ' resend ', 'Resend' or an explicitly empty value is
  // unknown. Only an unset variable means disabled.
  const mode = readDeliveryMode(env);
  if (mode === undefined || mode === 'disabled') {
    return { ok: false, mode: 'disabled', code: 'not_configured' };
  }
  if (mode !== 'resend' && mode !== 'log') {
    return { ok: false, mode: 'disabled', code: 'invalid_config' };
  }

  if (mode === 'log') {
    if (env.NODE_ENV === 'production') {
      return { ok: false, mode, code: 'invalid_config' };
    }
    return { ok: true, mode, apiKey: '', from: '', replyTo: null, allowlist: [] };
  }

  const apiKey = read(env, 'RESEND_API_KEY');
  const rawFrom = read(env, 'EMAIL_FROM');
  if (apiKey === undefined || rawFrom === undefined) {
    return { ok: false, mode, code: 'not_configured' };
  }
  // Checked before any request is built, so a key the native Request would
  // refuse (NUL, non-Latin-1) or silently send (DEL, C1) never gets that far.
  if (!API_KEY.test(apiKey)) {
    return { ok: false, mode, code: 'invalid_config' };
  }
  const from = parseFrom(rawFrom);
  if (from === null) {
    return { ok: false, mode, code: 'invalid_config' };
  }

  let replyTo = null;
  const rawReplyTo = read(env, 'EMAIL_REPLY_TO');
  if (rawReplyTo !== undefined) {
    if (!isBareAddress(rawReplyTo)) {
      return { ok: false, mode, code: 'invalid_config' };
    }
    replyTo = rawReplyTo;
  }

  // A malformed nonempty entry is invalid_config, never silently dropped.
  const allowlist = parseAllowlist(read(env, 'EMAIL_DEV_ALLOWED_RECIPIENTS'));
  if (allowlist === null) {
    return { ok: false, mode, code: 'invalid_config' };
  }

  return { ok: true, mode, apiKey, from, replyTo, allowlist };
}

module.exports = { readEmailConfig, readDeliveryMode, normalizeAddress };
