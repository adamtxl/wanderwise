// @ts-check
// Resend REST adapter. Everything Resend-specific (URL, headers, body shape,
// status mapping) stays in this file. Sends exactly one request and never
// retries. Uses native fetch semantics through an injected transport.
const { failure } = require('./results');

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * @typedef {(url: string, init: {
 *   method: string,
 *   headers: Record<string, string>,
 *   body: string,
 *   redirect: 'error',
 *   signal: AbortSignal,
 * }) => Promise<Response>} EmailTransport
 */

/**
 * @typedef {{
 *   to: string,
 *   subject: string,
 *   text: string,
 *   html?: string,
 *   idempotencyKey?: string,
 * }} ValidatedMessage
 */

/**
 * @typedef {{ apiKey: string, from: string, replyTo: string | null }} ResendSettings
 */

/**
 * @param {ResendSettings} settings
 * @param {ValidatedMessage} message
 */
function buildResendRequest(settings, message) {
  /** @type {Record<string, string>} */
  const headers = {
    Authorization: `Bearer ${settings.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (message.idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = message.idempotencyKey;
  }

  /** @type {Record<string, unknown>} */
  const body = {
    from: settings.from,
    to: [message.to],
    subject: message.subject,
    text: message.text,
  };
  if (message.html !== undefined) {
    body.html = message.html;
  }
  if (settings.replyTo) {
    body.reply_to = settings.replyTo;
  }

  return {
    url: RESEND_EMAILS_URL,
    // redirect: 'error' makes fetch fail on any 3xx instead of following it,
    // so the API key, recipient and bodies are never re-sent to a redirect
    // target. The failure surfaces as an ambiguous network_error.
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: /** @type {'error'} */ ('error'),
    },
  };
}

/**
 * Runs start() but settles as soon as the signal aborts, even if the
 * transport ignores the signal. Synchronous throws become rejections.
 * @template T
 * @param {() => T | Promise<T>} start
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function untilAborted(start, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(start)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * True when err is an abort or timeout, or the shared signal has fired. Used
 * for both the request and the response-body read.
 * @param {unknown} err
 * @param {AbortSignal} signal
 */
function isAbort(err, signal) {
  const name = err && typeof err === 'object' ? /** @type {{ name?: unknown }} */ (err).name : '';
  return signal.aborted || name === 'AbortError' || name === 'TimeoutError';
}

/**
 * Best-effort cancel of a ReadableStream or a reader. Never waits for the
 * cancel to finish (a source's cancel() may never settle), never throws, and
 * swallows a rejected cancel so it cannot become an unhandled rejection.
 * @param {{ cancel: (reason?: unknown) => unknown }} target
 */
function cancelQuietly(target) {
  try {
    const pending = /** @type {any} */ (target.cancel());
    if (pending && typeof pending.then === 'function') {
      pending.then(undefined, () => {});
    }
  } catch {
    // ignore
  }
}

/**
 * Releases an unread response body. Errors are ignored.
 * @param {unknown} response
 */
function discardBody(response) {
  try {
    const body = /** @type {Response} */ (response).body;
    // A locked body belongs to a reader; only that reader can cancel it.
    if (body && typeof body.cancel === 'function' && !body.locked) {
      cancelQuietly(body);
    }
  } catch {
    // ignore
  }
}

/**
 * Reads a 2xx body as text under the shared timeout signal.
 *
 * Response.text() locks the stream with a reader this module cannot reach,
 * and body.cancel() on a locked stream only rejects, so a body abandoned by a
 * timeout or a failed read would stay open. Reading through our own reader
 * means that on any failure the reader can be cancelled, which cancels the
 * underlying source (with native fetch, the connection). The cancel is not
 * awaited, so it adds no time to the budget, and the original error is
 * rethrown, so it does not change the result code.
 *
 * Decoding matches Response.text(): UTF-8, BOM stripped, malformed bytes
 * replaced with U+FFFD. A chunk that is not a Uint8Array fails the read, as
 * it does in text().
 * @param {Response} res
 * @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
async function readBodyText(res, signal) {
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    // No stream (an empty body, or a Response-like object): nothing to cancel.
    return untilAborted(() => res.text(), signal);
  }
  const reader = body.getReader();
  try {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await untilAborted(() => reader.read(), signal);
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw new TypeError('response body chunk is not a Uint8Array');
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (err) {
    cancelQuietly(reader);
    throw err;
  }
}

/**
 * Only a plain non-negative integer number of seconds is used. HTTP dates are
 * ignored.
 * @param {Response} response
 * @returns {number | undefined}
 */
function readRetryAfter(response) {
  try {
    const raw = response.headers?.get('retry-after');
    if (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw)) {
      const seconds = Number(raw.trim());
      if (Number.isSafeInteger(seconds)) {
        return seconds;
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * @typedef {{
 *   result: import('./results').EmailAccepted | import('./results').EmailFailure,
 *   status?: number,
 * }} AdapterOutcome
 */

/**
 * @param {unknown} response
 * @param {AbortSignal} signal
 * @returns {Promise<AdapterOutcome>}
 */
async function mapResponse(response, signal) {
  if (
    !response ||
    typeof response !== 'object' ||
    typeof (/** @type {any} */ (response).status) !== 'number'
  ) {
    return { result: failure('bad_response') };
  }
  const res = /** @type {Response} */ (response);
  const status = res.status;

  if (status >= 200 && status < 300) {
    // The body read shares the request's timeout signal, so one bounded
    // budget covers both the request and the body.
    /** @type {string} */
    let text;
    try {
      text = await readBodyText(res, signal);
    } catch (err) {
      if (isAbort(err, signal)) {
        return { result: failure('timeout', { status }), status };
      }
      return { result: failure('bad_response', { status }), status };
    }
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { result: failure('bad_response', { status }), status };
    }
    const id =
      parsed && typeof parsed === 'object'
        ? /** @type {{ id?: unknown }} */ (parsed).id
        : undefined;
    // Any string id is accepted (REQ-2, REQ-6), including ''.
    if (typeof id === 'string') {
      return { result: { ok: true, accepted: true, id }, status };
    }
    return { result: failure('bad_response', { status }), status };
  }

  discardBody(res);
  if (status === 401 || status === 403) {
    return { result: failure('auth_failed', { status }), status };
  }
  if (status === 429) {
    return {
      result: failure('rate_limited', { status, retryAfterSeconds: readRetryAfter(res) }),
      status,
    };
  }
  if (status >= 400 && status < 500) {
    return { result: failure('rejected', { status }), status };
  }
  if (status >= 500 && status < 600) {
    return { result: failure('provider_unavailable', { status }), status };
  }
  return { result: failure('bad_response', { status }), status };
}

/**
 * Sends one email through Resend. Never throws and never retries.
 * @param {ResendSettings} settings
 * @param {ValidatedMessage} message
 * @param {{ transport: EmailTransport, timeoutMs?: number }} options
 * @returns {Promise<AdapterOutcome>}
 */
async function sendViaResend(settings, message, { transport, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const { url, init } = buildResendRequest(settings, message);
  const signal = AbortSignal.timeout(timeoutMs);

  /** @type {unknown} */
  let response;
  /** @type {unknown} */
  let pending;
  try {
    response = await untilAborted(() => {
      pending = transport(url, { ...init, signal });
      return pending;
    }, signal);
  } catch (err) {
    if (isAbort(err, signal)) {
      // A transport that ignores the signal may still resolve later. That
      // response is never read, so release its body when it arrives.
      if (pending && typeof (/** @type {any} */ (pending).then) === 'function') {
        /** @type {Promise<unknown>} */ (pending).then(discardBody, () => {});
      }
      return { result: failure('timeout') };
    }
    return { result: failure('network_error') };
  }

  try {
    return await mapResponse(response, signal);
  } catch {
    return { result: failure('bad_response') };
  }
}

module.exports = { sendViaResend, buildResendRequest, RESEND_EMAILS_URL, DEFAULT_TIMEOUT_MS };
