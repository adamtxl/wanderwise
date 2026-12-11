// @ts-check
// Manual, opt-in check for server/email. See docs/transactional-email.md.
//
//   node scripts/email-smoke.js          validate config only, no network call
//   node scripts/email-smoke.js --send   send one test notice to EMAIL_SMOKE_TO
//
// --send refuses unless EMAIL_DELIVERY=resend, EMAIL_SMOKE_TO is a single
// bare address and EMAIL_SMOKE_TO is on EMAIL_DEV_ALLOWED_RECIPIENTS, whatever
// NODE_ENV is. Prints only the outcome code, the accepted flag and the
// provider id, as one line of ASCII-only JSON.
//
// Requiring this file does nothing (no .env load, no send). It runs only when
// executed directly, so server/__tests__/email-service.test.mjs can drive
// run() with an injected env and send function.
const { randomUUID } = require('node:crypto');

const { readEmailConfig, normalizeAddress } = require('../server/email/config');
const { sendEmail } = require('../server/email/emailService');
const { toSafeJson } = require('../server/email/safeJson');
const testNotice = require('../server/email/templates/testNotice');

const SILENT_LOGGER = Object.freeze({ info: () => {}, warn: () => {} });

/**
 * One line of ASCII-only JSON. The provider id is untrusted: toSafeJson
 * escapes line breaks and terminal control characters, and the value can be
 * recovered exactly with JSON.parse.
 * @param {string} code
 * @param {boolean} accepted
 * @param {string | null} id
 */
function formatReport(code, accepted, id) {
  return toSafeJson({ code, accepted, id });
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, to: string } | { ok: false, code: string }}
 */
function preflight(env) {
  const config = readEmailConfig(env);
  if (!config.ok) return { ok: false, code: config.code };
  if (config.mode !== 'resend') return { ok: false, code: 'invalid_config' };

  // The shared recipient check: it rejects CR, LF and other controls in the
  // raw value before trimming, and anything but a single bare address.
  const to = normalizeAddress(env.EMAIL_SMOKE_TO);
  if (to === null) return { ok: false, code: 'invalid_config' };
  if (!config.allowlist.includes(to)) return { ok: false, code: 'recipient_not_allowed' };
  return { ok: true, to };
}

/**
 * @param {{
 *   argv: string[],
 *   env: Record<string, string | undefined>,
 *   send?: typeof sendEmail,
 *   write?: (line: string) => void,
 * }} params
 * @returns {Promise<number>} the exit code
 */
async function run({ argv, env, send = sendEmail, write = (line) => console.log(line) }) {
  const wantsSend = argv.includes('--send');
  const check = preflight(env);
  if (!check.ok) {
    write(formatReport(check.code, false, null));
    return 1;
  }

  if (!wantsSend) {
    write(formatReport('ready', false, null));
    return 0;
  }

  const { subject, text, html } = testNotice.render({ displayName: 'WanderWise owner' });
  // The service logs its own one-line summary. A per-call logger drops it, so
  // this script prints only the code, the accepted flag and the provider id.
  // The global console is never touched, so other code running at the same
  // time keeps its logging.
  const result = await send(
    { to: check.to, subject, text, html, idempotencyKey: `smoke-${randomUUID()}` },
    { enforceAllowlist: true, env, logger: SILENT_LOGGER }
  );
  if (result.ok && result.accepted) {
    write(formatReport('accepted', true, result.id));
    return 0;
  }
  write(formatReport(result.ok ? 'logged' : result.code, false, null));
  return 1;
}

if (require.main === module) {
  require('dotenv').config();
  run({ argv: process.argv.slice(2), env: process.env })
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.log(formatReport('unexpected_error', false, null));
      process.exitCode = 1;
    });
}

module.exports = { run, preflight, formatReport };
