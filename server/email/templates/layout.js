// @ts-check
// Shared WanderWise email layout. Takes plain-text pieces, escapes them
// itself, and returns matching HTML and plain-text bodies. Pure: no I/O and no
// environment reads. Every piece is made well-formed first (toWellFormed), so
// a lone surrogate becomes U+FFFD in both bodies.
const { escapeHtml, toWellFormed } = require('./escape');

const FONT = 'font-family:Arial,Helvetica,sans-serif;';

/**
 * @param {string} value plain text, may contain line breaks
 * @returns {string} escaped HTML with <br> for line breaks
 */
function textToHtml(value) {
  return escapeHtml(toWellFormed(value)).replace(/\r\n|\r|\n/g, '<br>');
}

/**
 * @param {{
 *   title: string,
 *   heading: string,
 *   paragraphs: string[],
 *   footer: string,
 * }} content plain text only; never pass pre-built HTML
 * @returns {{ html: string, text: string }}
 */
function renderLayout({ title, heading, paragraphs, footer }) {
  const body = paragraphs
    .map(
      (paragraph) =>
        `<p style="${FONT}margin:0 0 16px;font-size:15px;line-height:1.6;color:#243b35;">${textToHtml(paragraph)}</p>`
    )
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(toWellFormed(title))}</title>
</head>
<body style="margin:0;padding:0;background-color:#eef3f1;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eef3f1;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" data-layout="wanderwise" style="max-width:560px;background-color:#ffffff;border-radius:8px;border:1px solid #d5e2dd;">
<tr><td style="${FONT}padding:18px 28px;background-color:#1f6f5c;border-radius:8px 8px 0 0;color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:0.5px;">WanderWise</td></tr>
<tr><td style="padding:28px 28px 12px;">
<h1 style="${FONT}margin:0 0 20px;font-size:20px;line-height:1.3;color:#1f6f5c;">${textToHtml(heading)}</h1>
${body}
</td></tr>
<tr><td style="${FONT}padding:16px 28px 24px;border-top:1px solid #e3ece8;font-size:12px;line-height:1.5;color:#6b7c76;">${textToHtml(footer)}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;

  const text = [
    'WanderWise',
    '',
    toWellFormed(heading),
    '',
    ...paragraphs.flatMap((p) => [toWellFormed(p), '']),
    '--',
    toWellFormed(footer),
    '',
  ].join('\n');

  return { html, text };
}

module.exports = { renderLayout };
