// @ts-check
// Escaping helpers for email templates. Every user-supplied value must go
// through escapeHtml before it reaches HTML, and through toSingleLine before
// it can reach a subject. Shorten single-line values with truncate, never
// with String.prototype.slice, which can split a surrogate pair.

/** @type {Record<string, string>} */
const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escapes & < > " ' for use in HTML text and attribute values.
 * @param {unknown} value non-strings become ''
 * @returns {string}
 */
function escapeHtml(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

// A high surrogate not followed by a low one, or a low surrogate not preceded
// by a high one.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * Replaces every lone surrogate with U+FFFD, so the result is well-formed
 * UTF-16 and encodes to UTF-8 without loss. Same result as
 * String.prototype.toWellFormed.
 * @param {unknown} value non-strings become ''
 * @returns {string}
 */
function toWellFormed(value) {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE, '\ufffd');
}

/**
 * Makes the value well-formed (toWellFormed), replaces CR, LF and other C0
 * controls, DEL and C1 controls with spaces, and collapses whitespace, so the
 * value is safe for a single header line such as a subject.
 * @param {unknown} value non-strings become ''
 * @returns {string}
 */
function toSingleLine(value) {
  return (
    toWellFormed(value)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * The first max characters of value, counted in code points (like
 * charLength in server/modules/email.js), so a surrogate pair such as an
 * emoji is kept whole or dropped whole, never split.
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
function truncate(value, max) {
  return Array.from(value).slice(0, max).join('');
}

module.exports = { escapeHtml, toSingleLine, toWellFormed, truncate };
