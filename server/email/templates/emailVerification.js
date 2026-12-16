// @ts-check
// Email verification template (WW-02B.2). Pure: no I/O, no environment reads,
// no logging. The caller builds the verification URL from APP_ORIGIN
// (server/modules/app-origin.js); the template only renders it. No images,
// tracking pixels, click-tracking parameters or third-party URLs.
const { renderLayout } = require('./layout');

const SUBJECT = 'Verify your WanderWise email address';

/**
 * @param {{ verificationUrl: string, expiresInMinutes: number }} params
 * @returns {{ subject: string, text: string, html: string }}
 */
function render({ verificationUrl, expiresInMinutes }) {
  if (typeof verificationUrl !== 'string') {
    throw new TypeError('verificationUrl must be a string');
  }
  if (!Number.isInteger(expiresInMinutes) || expiresInMinutes <= 0) {
    throw new TypeError('expiresInMinutes must be a positive integer');
  }
  const minutes = expiresInMinutes === 1 ? '1 minute' : `${expiresInMinutes} minutes`;

  // renderLayout validates the URL (http or https only) and escapes it.
  const { html, text } = renderLayout({
    title: SUBJECT,
    heading: 'Verify your email address',
    paragraphs: [
      'Please confirm that this is the email address for your WanderWise account by opening the link below.',
      `The link expires in ${minutes} and works only once. If it has expired, request a new one from your WanderWise profile.`,
      'If you did not request this, you can ignore this email. Nothing will change on your account.',
    ],
    action: { label: 'Verify email address', url: verificationUrl },
    footer:
      'You received this because someone asked to verify this address for a WanderWise account.',
  });

  return { subject: SUBJECT, text, html };
}

module.exports = { render, SUBJECT };
