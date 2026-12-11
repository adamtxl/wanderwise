// @ts-check
// JSON encoding for log lines and terminal output that may hold untrusted
// values (for example a provider id). The output is printable ASCII only:
// every character outside U+0020..U+007E is written as a \uXXXX escape. That
// blocks line breaks, ANSI/C1 terminal escapes and bidi overrides, and the
// encoding is reversible with JSON.parse, so distinct values stay distinct.

/**
 * @param {unknown} value
 * @returns {string}
 */
function toSafeJson(value) {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

module.exports = { toSafeJson };
