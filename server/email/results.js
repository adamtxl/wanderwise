// @ts-check
// Result shapes shared by the email service and the Resend adapter.
// Results only ever hold these fields: never provider bodies, exception
// messages, headers or request config.

/**
 * @typedef {'not_configured'
 *   | 'invalid_config'
 *   | 'invalid_message'
 *   | 'recipient_not_allowed'
 *   | 'test_transport_required'
 *   | 'auth_failed'
 *   | 'rejected'
 *   | 'rate_limited'
 *   | 'provider_unavailable'
 *   | 'timeout'
 *   | 'network_error'
 *   | 'bad_response'} EmailErrorCode
 */

/**
 * @typedef {{
 *   ok: false,
 *   code: EmailErrorCode,
 *   retryable: boolean,
 *   ambiguous: boolean,
 *   status?: number,
 *   retryAfterSeconds?: number,
 * }} EmailFailure
 */

/** @typedef {{ ok: true, accepted: true, id: string }} EmailAccepted */
/** @typedef {{ ok: true, accepted: false, mode: 'log' }} EmailLogged */
/** @typedef {EmailAccepted | EmailLogged | EmailFailure} EmailResult */

// [retryable, ambiguous]. Never both true.
// - retryable: the provider definitely did not accept the email and asked us
//   to try later.
// - ambiguous: the provider may or may not have accepted the email. A caller
//   that retries must reuse the original idempotency key.
/** @type {Record<EmailErrorCode, [boolean, boolean]>} */
const FAILURE_FLAGS = {
  not_configured: [false, false],
  invalid_config: [false, false],
  invalid_message: [false, false],
  recipient_not_allowed: [false, false],
  test_transport_required: [false, false],
  auth_failed: [false, false],
  rejected: [false, false],
  rate_limited: [true, false],
  provider_unavailable: [false, true],
  timeout: [false, true],
  network_error: [false, true],
  bad_response: [false, true],
};

/**
 * @param {EmailErrorCode} code
 * @param {{ status?: number, retryAfterSeconds?: number }} [details]
 * @returns {EmailFailure}
 */
function failure(code, details = {}) {
  const [retryable, ambiguous] = FAILURE_FLAGS[code];
  /** @type {EmailFailure} */
  const result = { ok: false, code, retryable, ambiguous };
  if (typeof details.status === 'number') {
    result.status = details.status;
  }
  if (typeof details.retryAfterSeconds === 'number') {
    result.retryAfterSeconds = details.retryAfterSeconds;
  }
  return result;
}

module.exports = { FAILURE_FLAGS, failure };
