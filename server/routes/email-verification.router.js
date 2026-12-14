// Email verification endpoints (WW-02B.2). See docs/email-verification.md.
//
//   POST /api/user/email-verification/request  (authenticated)
//   POST /api/user/email-verification/confirm  (unauthenticated, see below)
//
// Off unless EMAIL_VERIFICATION_ENABLED is exactly 'true' in the injected env,
// read on every request. createApp mounts disabledGate and bodyErrorHandler
// ahead of the session middleware, so with the flag off neither path reaches
// the session store, the database or the email service. The router repeats
// the check as a second safeguard.
//
// With the flag on, disabledGate also answers, still ahead of the session:
// every method other than POST (405), and every /confirm request that fails
// the IP limit (429) or token validation (400). Only a POST /request, or a
// POST /confirm carrying a canonical token, reaches the session store,
// passport and the router. errorHandler, mounted right after the router,
// turns a session, passport or other upstream failure on these paths into
// the JSON 500.
//
// /confirm is intentionally unauthenticated, a documented exception to the
// project convention that routes use rejectUnauthenticated: the emailed link
// may be opened in a browser that is logged out or logged in as someone else.
// It never logs the browser in (no req.login, no session writes).
//
// This is the only file outside server/email that may load server/email, and
// it loads only emailService and templates/emailVerification.
const { randomUUID } = require('node:crypto');

const express = require('express');

const emailService = require('../email/emailService');
const verificationTemplate = require('../email/templates/emailVerification');
const { readAppOrigin, buildVerificationUrl } = require('../modules/app-origin');
const { rejectUnauthenticated } = require('../modules/authentication-middleware');
const { logDbError } = require('../modules/db-errors');
const verification = require('../modules/email-verification');
const { requireExpectedAccount } = require('../modules/expected-account');
const { createIpRateLimiter, clientKey } = require('../modules/ip-rate-limit');

const { readEmailConfig, normalizeAddress, toSafeJson } = emailService;

const EXPIRES_IN_MINUTES = verification.TOKEN_TTL_MINUTES;
const REQUEST_IP_LIMIT = { max: 20, windowMs: 60 * 60 * 1000 };
const CONFIRM_IP_LIMIT = { max: 30, windowMs: 15 * 60 * 1000 };
const PROVIDER_RETRY_AFTER_DEFAULT = 60;
const PROVIDER_RETRY_AFTER_MAX = 3600;

const AMBIGUOUS_CODES = new Set([
  'timeout',
  'network_error',
  'provider_unavailable',
  'bad_response',
]);
const UNAVAILABLE_CODES = new Set([
  'not_configured',
  'invalid_config',
  'test_transport_required',
  'recipient_not_allowed',
]);
const SEND_FAILED_CODES = new Set(['auth_failed', 'rejected']);

// The err.type values the installed body-parser (1.20.x, with raw-body 2.5.x)
// sets (A-25): the eight A-25 names, plus the three the installed versions
// also emit (querystring.parse.rangeError from the extended urlencoded
// parser's depth limit, stream.not.readable from raw-body, and
// entity.verify.failed). A test checks this list against the installed
// sources. Any other error is passed on unchanged.
const BODY_PARSER_ERROR_TYPES = new Set([
  'entity.parse.failed',
  'entity.too.large',
  'charset.unsupported',
  'encoding.unsupported',
  'parameters.too.many',
  'request.aborted',
  'request.size.invalid',
  'stream.encoding.set',
  'querystring.parse.rangeError',
  'stream.not.readable',
  'entity.verify.failed',
]);

const isBodyParserError = (err) =>
  err !== null &&
  typeof err === 'object' &&
  typeof err.type === 'string' &&
  BODY_PARSER_ERROR_TYPES.has(err.type);

const MESSAGES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Sign in to continue',
  METHOD_NOT_ALLOWED: 'Use POST for this endpoint',
  INVALID_REQUEST: 'The request could not be read',
  INVALID_TOKEN: 'This verification link is invalid or has expired',
  TOO_MANY_REQUESTS: 'Too many requests. Please try again later.',
  PROFILE_NOT_FOUND: 'Profile not found',
  EMAIL_REQUIRED: 'Add an email address to your profile first',
  EMAIL_UNSUPPORTED: 'This email address cannot be verified',
  EMAIL_UNAVAILABLE: 'Email verification is temporarily unavailable',
  EMAIL_SEND_FAILED: 'The verification email could not be handed to the email provider',
  SERVER_ERROR: 'Something went wrong',
});

const errorBody = (code, message) => ({ code, message });

const setSecurityHeaders = (res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
};

const sendError = (res, status, code) =>
  res.status(status).json(errorBody(code, MESSAGES[code] ?? MESSAGES.SERVER_ERROR));

// One line per request, route and outcome only. Never tokens, hashes, URLs,
// recipients, message contents, idempotency keys, provider ids, bodies,
// parser messages or stacks.
const logOutcome = (route, outcome) => {
  try {
    console.info(`[email-verification] ${toSafeJson({ route, outcome })}`);
  } catch {
    // Logging never changes a response.
  }
};

// The sub-path relative to the mount point: 'request', 'confirm' or null.
// Matches the way Express routes them (case-insensitive, one optional
// trailing slash), so '/Confirm' and '/confirm/' are the confirm route here
// too.
const routeOf = (req) => {
  const p = typeof req.path === 'string' ? req.path.toLowerCase() : '';
  if (p === '/request' || p === '/request/') return 'request';
  if (p === '/confirm' || p === '/confirm/') return 'confirm';
  return null;
};

const methodNotAllowed = (res) => {
  res.set('Allow', 'POST');
  return sendError(res, 405, 'METHOD_NOT_ALLOWED');
};

const isPlainObject = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

// The canonical token from a /confirm request, or undefined. No SQL.
const confirmTokenOf = (req) => {
  const body = req.body;
  const token =
    req.is('application/json') &&
    isPlainObject(body) &&
    Object.prototype.hasOwnProperty.call(body, 'token')
      ? body.token
      : undefined;
  return verification.isCanonicalToken(token) ? token : undefined;
};

// /request runs this ahead of rejectUnauthenticated, so a signed-out caller
// gets the {code, message} body every other error uses (REQ-9) instead of
// the plain-text 'Unauthorized' that res.sendStatus(401) writes.
// rejectUnauthenticated still runs next, unchanged.
const unauthenticatedJson = (req, res, next) => {
  if (typeof req.isAuthenticated === 'function' && req.isAuthenticated()) return next();
  return sendError(res, 401, 'UNAUTHENTICATED');
};
/**
 * @param {{
 *   pool: { query: Function, connect: Function },
 *   sendEmail?: typeof emailService.sendEmail,
 *   env: Record<string, string | undefined>,
 *   transport?: Function,
 * }} options sendEmail defaults to the real email service.
 */
function createEmailVerificationRouter({ pool, sendEmail, env, transport } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('createEmailVerificationRouter needs a pool');
  }
  if (!env || typeof env !== 'object') {
    throw new TypeError('createEmailVerificationRouter needs an env object');
  }
  const send = sendEmail ?? emailService.sendEmail;
  if (typeof send !== 'function') throw new TypeError('sendEmail must be a function');
  if (transport !== undefined && typeof transport !== 'function') {
    throw new TypeError('transport must be a function');
  }

  // Shared by router, bodyErrorHandler and disabledGate: one limiter per path,
  // one sweep state, one clientKey and one flag reader per factory call.
  const requestLimiter = createIpRateLimiter(REQUEST_IP_LIMIT);
  const confirmLimiter = createIpRateLimiter(CONFIRM_IP_LIMIT);
  const isEnabled = () => env.EMAIL_VERIFICATION_ENABLED === 'true';
  const keyFor = clientKey;

  // Single-flight sweep. The flag is set before pool.connect, so a trigger
  // that arrives while a sweep waits for a connection is skipped, not queued.
  const sweepState = { running: false, started: 0 };
  const triggerSweep = () => {
    if (sweepState.running) return;
    sweepState.running = true;
    sweepState.started += 1;
    let pending;
    try {
      pending = Promise.resolve(verification.sweepExpired(pool));
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending
      .catch((err) => logDbError('[email-verification] sweep failed', err))
      .finally(() => {
        sweepState.running = false;
      });
  };

  const notFound = (res) => sendError(res, 404, 'NOT_FOUND');

  // Requests whose /confirm IP attempt and token validation already ran in
  // disabledGate. The router does not count them again.
  const admittedConfirms = new WeakSet();

  // /confirm steps (2) and (3) of REQ-7: one IP attempt, then validation
  // without SQL. Returns the token, or undefined after answering.
  const admitConfirm = (req, res) => {
    const limit = confirmLimiter.tryAcquire(keyFor(req));
    if (!limit.ok) {
      logOutcome('confirm', 'ip_rate_limited');
      res.set('Retry-After', String(limit.retryAfterSeconds));
      sendError(res, 429, 'TOO_MANY_REQUESTS');
      return undefined;
    }
    const token = confirmTokenOf(req);
    if (token === undefined) {
      logOutcome('confirm', 'invalid_token');
      sendError(res, 400, 'INVALID_TOKEN');
      return undefined;
    }
    return token;
  };

  // Mounted ahead of the session middleware. Never reads the session,
  // cookies or the database. Flag off: 404 for everything. Flag on: 405 for
  // any method but POST on either path, and the /confirm IP limit and token
  // validation, so none of those reach the session store or passport. A
  // POST /request, a POST /confirm with a canonical token and any other
  // sub-path go on unchanged.
  function disabledGate(req, res, next) {
    if (!isEnabled()) {
      setSecurityHeaders(res);
      return notFound(res);
    }
    const route = routeOf(req);
    if (route === null) return next();
    setSecurityHeaders(res);
    if (req.method !== 'POST') return methodNotAllowed(res);
    if (route === 'confirm') {
      if (admitConfirm(req, res) === undefined) return undefined;
      admittedConfirms.add(req);
    }
    return next();
  }

  // Body-parser errors on the verification paths (A-25). Mounted after the
  // parsers and ahead of static files and the session middleware. Never logs
  // or returns the parser message, the body or a stack. Express recognizes an
  // error handler by its four parameters, so `err` and `next` stay declared.
  function bodyErrorHandler(err, req, res, next) {
    // Flag off: every request on these paths is a 404, whatever went wrong.
    if (!isEnabled()) {
      setSecurityHeaders(res);
      return notFound(res);
    }
    if (!isBodyParserError(err)) return next(err);
    setSecurityHeaders(res);
    const route = routeOf(req);
    if (route === null) return notFound(res);
    if (req.method !== 'POST') return methodNotAllowed(res);
    if (route === 'confirm') {
      const limit = confirmLimiter.tryAcquire(keyFor(req));
      if (!limit.ok) {
        logOutcome('confirm', 'ip_rate_limited');
        res.set('Retry-After', String(limit.retryAfterSeconds));
        return sendError(res, 429, 'TOO_MANY_REQUESTS');
      }
      logOutcome('confirm', 'body_rejected');
      return sendError(res, 400, 'INVALID_TOKEN');
    }
    logOutcome('request', 'body_rejected');
    return sendError(res, 400, 'INVALID_REQUEST');
  }

  // Mounted right after the router. Catches what reaches it on the two
  // verification routes: a session store or passport failure, or an error
  // bodyErrorHandler passed on. Answers with the JSON 500 and both headers,
  // and logs only the outcome and logDbError's code and constraint. Other
  // sub-paths, and responses already started, go on unchanged.
  function errorHandler(err, req, res, next) {
    const route = routeOf(req);
    if (route === null || res.headersSent) return next(err);
    setSecurityHeaders(res);
    if (!isEnabled()) return notFound(res);
    logDbError('[email-verification] request failed', err);
    logOutcome(route, 'server_error');
    return sendError(res, 500, 'SERVER_ERROR');
  }

  const router = express.Router();

  router.use((req, res, next) => {
    setSecurityHeaders(res);
    // Second safeguard; disabledGate already answered when the flag is off.
    if (!isEnabled()) return notFound(res);
    next();
  });

  // A definite send failure: delete this request's token (A-29) and answer
  // with the failure. A failed compensation is logged (code and constraint
  // only) and never changes the response.
  const definiteFailure = async (res, userId, tokenHash, status, code, outcome, retryAfter) => {
    try {
      await verification.deleteIssuedToken(pool, userId, tokenHash);
    } catch (err) {
      logDbError('[email-verification] compensating delete failed', err);
    }
    logOutcome('request', outcome);
    if (retryAfter !== undefined) res.set('Retry-After', String(retryAfter));
    return sendError(res, status, code);
  };

  router.post(
    '/request',
    unauthenticatedJson,
    rejectUnauthenticated,
    requireExpectedAccount,
    async (req, res) => {
      // Body fields are ignored: only req.user.id and the stored email count.
      const limit = requestLimiter.tryAcquire(keyFor(req));
      if (!limit.ok) {
        logOutcome('request', 'ip_rate_limited');
        res.set('Retry-After', String(limit.retryAfterSeconds));
        return sendError(res, 429, 'TOO_MANY_REQUESTS');
      }

      // Preflight, no database access.
      let configOk = false;
      try {
        configOk = readEmailConfig(env).ok === true;
      } catch {
        configOk = false;
      }
      const origin = readAppOrigin(env);
      if (!configOk || !origin.ok) {
        logOutcome('request', 'email_unavailable');
        return sendError(res, 503, 'EMAIL_UNAVAILABLE');
      }

      const userId = req.user.id;
      let issued;
      try {
        issued = await verification.beginIssuance(pool, userId, {
          normalizeRecipient: normalizeAddress,
        });
      } catch (err) {
        logDbError('[email-verification] issuance failed', err);
        logOutcome('request', 'server_error');
        return sendError(res, 500, 'SERVER_ERROR');
      }

      switch (issued.outcome) {
        case 'not_found':
          logOutcome('request', 'not_found');
          return res.status(404).json(errorBody('NOT_FOUND', MESSAGES.PROFILE_NOT_FOUND));
        case 'email_required':
          logOutcome('request', 'email_required');
          return sendError(res, 409, 'EMAIL_REQUIRED');
        case 'already_verified':
          logOutcome('request', 'already_verified');
          return res.status(200).json({ status: 'already_verified' });
        case 'email_unsupported':
          logOutcome('request', 'email_unsupported');
          return sendError(res, 422, 'EMAIL_UNSUPPORTED');
        case 'rate_limited':
          logOutcome('request', 'rate_limited');
          res.set('Retry-After', String(issued.retryAfterSeconds));
          return sendError(res, 429, 'TOO_MANY_REQUESTS');
        case 'issued':
          break;
        default:
          logOutcome('request', 'server_error');
          return sendError(res, 500, 'SERVER_ERROR');
      }

      // Committed; nothing is held from here on. The sweep starts only after
      // this response has been written, and is never awaited.
      res.once('finish', triggerSweep);
      const { tokenHash, recipient } = issued;

      let message;
      try {
        const { subject, text, html } = verificationTemplate.render({
          verificationUrl: buildVerificationUrl(origin.origin, issued.token),
          expiresInMinutes: EXPIRES_IN_MINUTES,
        });
        message = {
          to: recipient,
          subject,
          text,
          html,
          idempotencyKey: `email-verification-${randomUUID()}`,
        };
      } catch {
        return definiteFailure(res, userId, tokenHash, 500, 'SERVER_ERROR', 'render_failed');
      }

      // Exactly one send, never retried, with the service's own redacting
      // logger.
      let result;
      try {
        result = await send(message, transport ? { env, transport } : { env });
      } catch {
        // sendEmail never rejects; a replacement that does is treated as
        // ambiguous, since the email may have gone out.
        result = { ok: false, code: 'bad_response' };
      }
      message = undefined;

      if (result && result.ok === true) {
        const status = result.accepted === true ? 'accepted' : 'logged';
        logOutcome('request', status);
        return res.status(202).json({ status, expiresInMinutes: EXPIRES_IN_MINUTES });
      }

      const code = result && typeof result.code === 'string' ? result.code : 'bad_response';
      if (UNAVAILABLE_CODES.has(code)) {
        return definiteFailure(res, userId, tokenHash, 503, 'EMAIL_UNAVAILABLE', code);
      }
      if (SEND_FAILED_CODES.has(code)) {
        return definiteFailure(res, userId, tokenHash, 502, 'EMAIL_SEND_FAILED', code);
      }
      if (code === 'rate_limited') {
        const provided = result.retryAfterSeconds;
        const retryAfter =
          typeof provided === 'number' && Number.isFinite(provided) && provided >= 0
            ? Math.min(PROVIDER_RETRY_AFTER_MAX, Math.ceil(provided))
            : PROVIDER_RETRY_AFTER_DEFAULT;
        return definiteFailure(
          res,
          userId,
          tokenHash,
          503,
          'EMAIL_SEND_FAILED',
          'provider_rate_limited',
          retryAfter
        );
      }
      if (code === 'invalid_message') {
        return definiteFailure(res, userId, tokenHash, 500, 'SERVER_ERROR', code);
      }

      // Ambiguous (AMBIGUOUS_CODES, or anything unknown): the email may have
      // been accepted, so the token is kept and nothing is retried.
      logOutcome('request', AMBIGUOUS_CODES.has(code) ? code : 'unknown_result');
      return res.status(202).json({ status: 'unconfirmed', expiresInMinutes: EXPIRES_IN_MINUTES });
    }
  );

  router.post('/confirm', async (req, res) => {
    // Normally disabledGate already counted the IP attempt and validated the
    // token ahead of the session; the attempt is not counted twice. Without
    // the gate in front, the router does both itself. Either way: no SQL
    // before a canonical token.
    let token;
    if (admittedConfirms.has(req)) {
      token = confirmTokenOf(req);
      if (token === undefined) {
        logOutcome('confirm', 'invalid_token');
        return sendError(res, 400, 'INVALID_TOKEN');
      }
    } else {
      token = admitConfirm(req, res);
      if (token === undefined) return undefined;
    }

    let redeemed;
    try {
      redeemed = await verification.redeemToken(pool, token);
    } catch (err) {
      logDbError('[email-verification] redemption failed', err);
      logOutcome('confirm', 'server_error');
      return sendError(res, 500, 'SERVER_ERROR');
    }
    if (redeemed.outcome === 'verified') {
      logOutcome('confirm', 'verified');
      return res.status(200).json({ status: 'verified' });
    }
    if (redeemed.outcome === 'invalid') {
      logOutcome('confirm', 'invalid_token');
      return sendError(res, 400, 'INVALID_TOKEN');
    }
    logOutcome('confirm', 'server_error');
    return sendError(res, 500, 'SERVER_ERROR');
  });

  // Any other method on either path: 405, no state touched.
  router.all(['/request', '/confirm'], (req, res) => methodNotAllowed(res));

  // Test hooks: read-only views of the shared state.
  const internals = Object.freeze({
    requestLimiter,
    confirmLimiter,
    clientKey: keyFor,
    isEnabled,
    sweepState,
  });

  return { router, bodyErrorHandler, disabledGate, errorHandler, internals };
}

module.exports = { createEmailVerificationRouter };
