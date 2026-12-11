// @ts-check
// Example template: a test notice used by scripts/email-smoke.js.
//
// Template convention: one pure module per email (verification, recovery,
// notifications, invitations, ...). Each exports render(params) and returns
// { subject, text, html }. Templates never read the environment, never send,
// and never log. User-supplied values go through toSingleLine before they can
// reach the subject, and through the layout (which escapes them) into HTML.
const { toSingleLine, truncate } = require('./escape');
const { renderLayout } = require('./layout');

// In code points (see truncate).
const MAX_NAME_IN_SUBJECT = 80;
const DEFAULT_MESSAGE =
  'This is a test notice from WanderWise. If you can read it, transactional email is working.';

/**
 * @param {{ displayName?: unknown, message?: unknown }} [params]
 * @returns {{ subject: string, text: string, html: string }}
 */
function render({ displayName, message } = {}) {
  const name = truncate(toSingleLine(displayName), MAX_NAME_IN_SUBJECT).trim() || 'traveler';
  const body = typeof message === 'string' && message.trim() !== '' ? message : DEFAULT_MESSAGE;

  const subject = `WanderWise test notice for ${name}`;
  const { html, text } = renderLayout({
    title: subject,
    heading: 'Test notice',
    paragraphs: [
      `Hi ${name},`,
      body,
      'This email was sent to check that WanderWise can deliver account email. No action is needed.',
    ],
    footer:
      'You received this because a WanderWise administrator sent a test notice to this address.',
  });

  return { subject, text, html };
}

module.exports = { render };
