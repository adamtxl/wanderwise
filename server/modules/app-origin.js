// The public origin of the frontend, used to build links in emails.
//
// Read lazily from the injected env on every call (APP_ORIGIN), never from
// the request: req.headers, Host, X-Forwarded-Host and X-Forwarded-Proto are
// never consulted, so a request cannot choose where an emailed link points.
//
// APP_ORIGIN rules (A-3). The value must be an origin, with or without one
// trailing '/':
// - parses as an absolute URL with the http: or https: scheme;
// - https: when NODE_ENV is exactly 'production';
// - http: only outside production, and only for the loopback hosts
//   localhost, 127.0.0.1 and [::1];
// - no username or password;
// - no path (other than a single '/'), query or fragment, not even an empty
//   '?' or '#', a dot segment or a backslash;
// - printable ASCII only: no whitespace or control characters, and an
//   international host written as punycode.
// Equivalent spellings of the same origin are accepted and normalized by the
// WHATWG URL parser: 'HTTPS://App.Example.com', 'https://app.example.com:443'
// and 'https://app.example.com/' all give 'https://app.example.com'. The
// returned value is always url.origin, so links never use the raw spelling.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const RAW_ORIGIN = /^https?:\/\/[\x21\x22\x24-\x2e\x30-\x3e\x40-\x5b\x5d-\x7e]+\/?$/i;
// That is: printable ASCII except '/', '?', '\\' and '#' in the authority.

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, origin: string } | { ok: false }}
 */
function readAppOrigin(env) {
  const raw = env ? env.APP_ORIGIN : undefined;
  if (typeof raw !== 'string' || raw === '') return { ok: false };
  // Printable ASCII only (an international host must be written as
  // punycode), and nothing after the authority but one optional '/'.
  // Checked on the raw text, because the URL parser would quietly drop or
  // normalize whitespace, dot segments, backslashes and empty '?' or '#'.
  if (!RAW_ORIGIN.test(raw)) return { ok: false };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false };
  if (url.protocol === 'http:') {
    if (env.NODE_ENV === 'production') return { ok: false };
    if (!LOOPBACK_HOSTS.has(url.hostname)) return { ok: false };
  }
  if (url.username !== '' || url.password !== '') return { ok: false };
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return { ok: false };
  return { ok: true, origin: url.origin };
}

// Mirrors the canonical token check in email-verification.js, so a URL is
// never built around anything else.
const TOKEN_IN_URL = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/**
 * The verification link. The token travels in the fragment, which browsers
 * never send to a server or in a Referer header.
 * @param {string} origin a value returned by readAppOrigin
 * @param {string} token
 * @returns {string}
 */
function buildVerificationUrl(origin, token) {
  if (typeof token !== 'string' || !TOKEN_IN_URL.test(token)) {
    throw new TypeError('token must be a canonical verification token');
  }
  return `${origin}/verify-email#token=${token}`;
}

module.exports = { readAppOrigin, buildVerificationUrl };
