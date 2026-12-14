// @ts-check
// Transactional email service. Sends one email per call and resolves to a
// result object; it never rejects and never retries. Its only application
// caller is server/routes/email-verification.router.js. See
// docs/transactional-email.md.
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const { charLength } = require('../modules/email');

const { readEmailConfig, readDeliveryMode, normalizeAddress } = require('./config');
const { sendViaResend, DEFAULT_TIMEOUT_MS } = require('./resendAdapter');
const { failure } = require('./results');
const { toSafeJson } = require('./safeJson');

const MAX_SUBJECT_LENGTH = 998;
// Characters a subject may never contain: every Cc control (C0, which
// includes CR, LF and tab, DEL and C1) and the explicit bidi embedding,
// override and isolate controls (U+202A to U+202E, U+2066 to U+2069).
// Ordinary RTL text, the implicit marks LRM, RLM and ALM, combining marks,
// ZWJ, ZWNJ and emoji stay allowed.
// eslint-disable-next-line no-control-regex
const UNSAFE_IN_SUBJECT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
// 1 to 256 printable ASCII characters, with no space at either end. Native
// fetch (Headers) strips leading and trailing whitespace from header values,
// so ' k' and 'k' would reach Resend as the same key. Such keys are rejected,
// never trimmed.
const IDEMPOTENCY_KEY = /^[\x21-\x7e](?:[\x20-\x7e]{0,254}[\x21-\x7e])?$/;
// AbortSignal.timeout accepts at most this many milliseconds.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * @typedef {{
 *   to: string,
 *   subject: string,
 *   text: string,
 *   html?: string,
 *   idempotencyKey?: string,
 * }} EmailMessage
 */

/**
 * @typedef {{
 *   transport?: import('./resendAdapter').EmailTransport,
 *   timeoutMs?: number,
 *   enforceAllowlist?: boolean,
 *   env?: Record<string, string | undefined>,
 *   logger?: EmailLogger,
 * }} SendOptions
 */

/**
 * Where this call's one log record goes. Defaults to console. Scoped to the
 * call, so a caller can silence or capture it without touching the global
 * console.
 * @typedef {{ info: (line: string) => void, warn: (line: string) => void }} EmailLogger
 */

let warnedNotConfigured = false;

/**
 * @param {unknown} options
 * @returns {{
 *   transport: import('./resendAdapter').EmailTransport | undefined,
 *   timeoutMs: number,
 *   enforceAllowlist: boolean,
 *   env: Record<string, string | undefined>,
 *   logger: EmailLogger,
 * } | null} null when malformed
 */
function readOptions(options) {
  if (options === undefined) {
    return {
      transport: undefined,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      enforceAllowlist: false,
      env: process.env,
      logger: console,
    };
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    return null;
  }
  const { transport, timeoutMs, enforceAllowlist, env, logger } =
    /** @type {Record<string, unknown>} */ (options);
  if (transport !== undefined && typeof transport !== 'function') return null;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_TIMEOUT_MS)
  ) {
    return null;
  }
  if (enforceAllowlist !== undefined && typeof enforceAllowlist !== 'boolean') return null;
  if (env !== undefined && (env === null || typeof env !== 'object')) return null;
  if (
    logger !== undefined &&
    (logger === null ||
      typeof logger !== 'object' ||
      typeof (/** @type {any} */ (logger).info) !== 'function' ||
      typeof (/** @type {any} */ (logger).warn) !== 'function')
  ) {
    return null;
  }

  return {
    transport: /** @type {import('./resendAdapter').EmailTransport | undefined} */ (transport),
    timeoutMs: timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Math.ceil(timeoutMs),
    enforceAllowlist: enforceAllowlist === true,
    env: env === undefined ? process.env : /** @type {Record<string, string | undefined>} */ (env),
    logger: logger === undefined ? console : /** @type {EmailLogger} */ (logger),
  };
}

/**
 * True under Vitest or NODE_ENV=test, checked on both the real process
 * environment and any injected env, so the stricter answer wins.
 * @param {Record<string, string | undefined>} env
 */
function isTestRuntime(env) {
  return [process.env, env].some(
    (source) => source.VITEST !== undefined || source.NODE_ENV === 'test'
  );
}

/**
 * @param {unknown} message
 * @returns {import('./resendAdapter').ValidatedMessage | null}
 */
function validateMessage(message) {
  if (!message || typeof message !== 'object') return null;
  const { to, subject, text, html, idempotencyKey } = /** @type {Record<string, unknown>} */ (
    message
  );

  // Same strict bare-address check as the allowlist and EMAIL_SMOKE_TO.
  const normalizedTo = normalizeAddress(to);
  if (normalizedTo === null) return null;
  // Every part must be well-formed Unicode (no lone surrogates). Templates
  // repair their input with toWellFormed; a direct caller that skips that is
  // rejected here, before any transport call.
  if (
    typeof subject !== 'string' ||
    subject.length === 0 ||
    !subject.isWellFormed() ||
    charLength(subject) > MAX_SUBJECT_LENGTH ||
    UNSAFE_IN_SUBJECT.test(subject)
  ) {
    return null;
  }
  if (typeof text !== 'string' || text.length === 0 || !text.isWellFormed()) return null;
  if (html !== undefined && (typeof html !== 'string' || !html.isWellFormed())) return null;
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey))
  ) {
    return null;
  }

  /** @type {import('./resendAdapter').ValidatedMessage} */
  const validated = { to: normalizedTo, subject, text };
  if (html !== undefined) validated.html = /** @type {string} */ (html);
  if (idempotencyKey !== undefined)
    validated.idempotencyKey = /** @type {string} */ (idempotencyKey);
  return validated;
}

/**
 * SHA-256 hex digest of JSON.stringify(id). JSON.stringify escapes lone
 * surrogates (\ud800) instead of replacing them with U+FFFD the way UTF-8
 * encoding does, so ids that differ only in lone surrogates get different
 * digests. Exported for tests and for callers correlating a result with a log.
 * @param {string} id
 * @returns {string}
 */
function providerIdDigest(id) {
  return createHash('sha256').update(JSON.stringify(id), 'utf8').digest('hex');
}

/**
 * Logs exactly one structured line per send with mode, outcome, status,
 * duration and (when accepted) the provider id digest. Nothing else.
 *
 * The raw provider id is never logged, whatever its shape. An accepted send
 * logs only `idSha256` (providerIdDigest), which is for correlation, not a
 * confidentiality guarantee: anyone holding a candidate id can hash it and
 * match. The result keeps the exact original id. The line is encoded with
 * toSafeJson, so no value can add a line break or a terminal escape.
 *
 * Level: a disabled-mode not_configured result is a warning the first time in
 * the process and informational after that. Other failures are warnings;
 * successes are informational.
 * @param {EmailLogger} logger
 * @param {import('./config').EmailMode} mode
 * @param {import('./results').EmailResult} result
 * @param {number | undefined} status
 * @param {number} durationMs
 */
function logSend(logger, mode, result, status, durationMs) {
  try {
    /** @type {Record<string, string | number | null>} */
    const entry = {
      mode,
      outcome: result.ok ? (result.accepted ? 'accepted' : 'logged') : result.code,
      status: typeof status === 'number' ? status : null,
      durationMs,
    };
    if (result.ok && result.accepted) {
      entry.idSha256 = providerIdDigest(result.id);
    }
    const line = `[email] send ${toSafeJson(entry)}`;

    let warn = !result.ok;
    if (!result.ok && result.code === 'not_configured' && mode === 'disabled') {
      warn = !warnedNotConfigured;
      warnedNotConfigured = true;
    }
    if (warn) {
      logger.warn(line);
    } else {
      logger.info(line);
    }
  } catch {
    // Logging must never break a send.
  }
}

/**
 * @typedef {{
 *   mode: import('./config').EmailMode,
 *   requestStarted: boolean,
 *   logger: EmailLogger,
 * }} SendContext
 */

/**
 * @param {unknown} message
 * @param {unknown} options
 * @param {SendContext} ctx
 * @returns {Promise<{ result: import('./results').EmailResult, status?: number }>}
 */
async function attemptSend(message, options, ctx) {
  const opts = readOptions(options);
  if (!opts) {
    return { result: failure('invalid_config') };
  }
  ctx.logger = opts.logger;
  const { env } = opts;

  const requestedMode = readDeliveryMode(env);
  if (requestedMode === 'resend' || requestedMode === 'log') {
    ctx.mode = requestedMode;
  }

  // Test-mode hard stop. Runs before config validation, the production check
  // and the allowlist, so inherited production-like variables can never cause
  // a real request from a test run.
  if (requestedMode === 'resend' && !opts.transport && isTestRuntime(env)) {
    return { result: failure('test_transport_required') };
  }

  const config = readEmailConfig(env);
  if (!config.ok) {
    return { result: failure(config.code) };
  }
  ctx.mode = config.mode;

  const validated = validateMessage(message);
  if (!validated) {
    return { result: failure('invalid_message') };
  }

  if (config.mode === 'log') {
    return { result: { ok: true, accepted: false, mode: 'log' } };
  }

  // Non-production recipient guard. enforceAllowlist can only tighten it.
  const allowlistRequired = env.NODE_ENV !== 'production' || opts.enforceAllowlist;
  if (allowlistRequired && !config.allowlist.includes(validated.to)) {
    return { result: failure('recipient_not_allowed') };
  }

  // Never fall back to the real fetch in a test run.
  if (!opts.transport && isTestRuntime(env)) {
    return { result: failure('test_transport_required') };
  }
  const transport = opts.transport ?? globalThis.fetch;
  if (typeof transport !== 'function') {
    return { result: failure('invalid_config') };
  }

  ctx.requestStarted = true;
  const outcome = await sendViaResend(config, validated, {
    transport: /** @type {import('./resendAdapter').EmailTransport} */ (transport),
    timeoutMs: opts.timeoutMs,
  });
  return outcome;
}

/**
 * Sends one transactional email. Always resolves, never rejects.
 *
 * `accepted: true` means the provider accepted the email for delivery, not
 * that it reached an inbox.
 *
 * @param {EmailMessage} message
 * @param {SendOptions} [options]
 * @returns {Promise<import('./results').EmailResult>}
 */
async function sendEmail(message, options) {
  const started = performance.now();
  // A malformed options object (including a malformed logger) logs to console.
  /** @type {SendContext} */
  const ctx = { mode: 'disabled', requestStarted: false, logger: console };

  /** @type {import('./results').EmailResult} */
  let result;
  /** @type {number | undefined} */
  let status;
  try {
    const outcome = await attemptSend(message, options, ctx);
    result = outcome.result;
    status = outcome.status;
  } catch {
    // Unexpected internal error. If a request may have gone out, report it
    // as ambiguous so callers do not assume it was not sent.
    result = ctx.requestStarted ? failure('bad_response') : failure('invalid_config');
  }

  logSend(ctx.logger, ctx.mode, result, status, Math.round(performance.now() - started));
  return result;
}

// readEmailConfig, normalizeAddress and toSafeJson are re-exported so that the
// one application caller (server/routes/email-verification.router.js) can
// preflight the configuration, check a recipient and encode its log line while
// loading nothing from server/email except this module and its template.
module.exports = { sendEmail, providerIdDigest, readEmailConfig, normalizeAddress, toSafeJson };
