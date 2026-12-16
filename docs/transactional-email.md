# Transactional email (`server/email/`)

A small backend service that sends one email through Resend's REST API using
native `fetch`. It has exactly one application caller:
`server/routes/email-verification.router.js` (WW-02B.2, see
[email-verification.md](email-verification.md)), which loads only
`emailService.js` and `templates/emailVerification.js`. Nothing else in
`server.js`, `server/app.js`, the routes, `server/modules` or
`server/strategies` loads `server/email`; a test in
`server/__tests__/email-service.test.mjs` enforces that, including the index
form `require('../email')`. Later work (recovery, notifications, invitations)
will add callers.

| File                                          | Purpose                                                  |
| --------------------------------------------- | -------------------------------------------------------- |
| `server/email/emailService.js`                | `sendEmail()`: options, guards, validation, logging      |
| `server/email/config.js`                      | Reads and validates the `EMAIL_*` / `RESEND_*` variables |
| `server/email/resendAdapter.js`               | Resend request building and status mapping (Resend only) |
| `server/email/results.js`                     | Result codes and their `retryable` / `ambiguous` flags   |
| `server/email/safeJson.js`                    | ASCII-only JSON for log lines and smoke output           |
| `server/email/templates/escape.js`            | `escapeHtml`, `toSingleLine`, `toWellFormed`, `truncate` |
| `server/email/templates/layout.js`            | WanderWise HTML shell and matching plain text            |
| `server/email/templates/testNotice.js`        | Example template                                         |
| `server/email/templates/emailVerification.js` | Verification email (WW-02B.2)                            |
| `scripts/email-smoke.js`                      | Manual opt-in check                                      |

## 1. Interface

```js
const { sendEmail } = require('./email/emailService');

const result = await sendEmail(
  { to, subject, text, html /* optional */, idempotencyKey /* optional */ },
  { transport, timeoutMs, enforceAllowlist, env, logger } // all optional
);
```

- `to`: exactly one bare address, checked by `normalizeAddress`
  (`server/email/config.js`), the same check used for every
  `EMAIL_DEV_ALLOWED_RECIPIENTS` entry and for `EMAIL_SMOKE_TO` (section 3,
  "Recipient syntax"). It is trimmed of surrounding spaces and lowercased.
  Anything else is `invalid_message`.
- `subject`: non-empty, at most 998 characters, well-formed Unicode
  (`String.prototype.isWellFormed`, so no lone surrogates), and no control or
  explicit bidi character: no Cc character (C0, which includes CR, LF and
  tab, DEL and C1) and none of U+202A to U+202E or U+2066 to U+2069.
  International text, ordinary RTL text, the implicit marks LRM, RLM and ALM
  (U+200E, U+200F, U+061C), combining marks, ZWJ, ZWNJ and emoji are
  allowed. Anything else is `invalid_message`, before any transport call.
- `text`: non-empty string, well-formed Unicode. Always send a plain-text
  part. Line breaks (CR, LF) and tabs are allowed.
- `html`: optional string, well-formed Unicode.
- `idempotencyKey`: optional, 1 to 256 printable ASCII characters, with no
  space at the start or end. Sent unchanged as the `Idempotency-Key` header.
  A key with leading or trailing whitespace is `invalid_message`, never
  trimmed: native `fetch` strips that whitespace from header values, so
  `" key"` and `"key"` would otherwise reach Resend as the same key.

Options:

- `transport`: a `fetch`-compatible function. Defaults to `globalThis.fetch`
  outside tests. Required in tests (see section 5).
- `timeoutMs`: timeout, default 10 000 ms (`AbortSignal.timeout`). One budget
  covers both the request and reading the response body.
- `enforceAllowlist`: `true` applies the recipient allowlist even in
  production. `false` never loosens it.
- `env`: environment to read instead of `process.env`.
- `logger`: optional `{ info(line), warn(line) }` that receives this call's
  one log record instead of `console`. Scoped to the call; the global
  `console` is never modified. A logger that is not an object with both
  methods makes the call `invalid_config` (that record then goes to
  `console`). A logger that throws is ignored: logging never changes the
  result. `scripts/email-smoke.js` passes a silent logger.

Invalid input of any kind (including a malformed options object, or a
transport that throws) never makes `sendEmail` reject. It always resolves to
one of the results below. It never retries.

### Result contract

| Result                                                                   | Meaning                                       |
| ------------------------------------------------------------------------ | --------------------------------------------- |
| `{ ok: true, accepted: true, id }`                                       | Resend accepted the email (2xx with an `id`). |
| `{ ok: true, accepted: false, mode: 'log' }`                             | Log mode: nothing was sent.                   |
| `{ ok: false, code, retryable, ambiguous, status?, retryAfterSeconds? }` | Not sent, or the outcome is unknown.          |

**`accepted` means the provider accepted the email for delivery. It does not
mean the email reached an inbox.** Nothing in this service confirms delivery,
and no result has a `delivered` field.

Failure codes:

| `code`                    | When                                                                                                                               | retryable | ambiguous |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| `not_configured`          | `EMAIL_DELIVERY` unset or `disabled`, or a required value missing                                                                  | no        | no        |
| `invalid_config`          | Unknown or empty mode, log mode in production, malformed value (including any malformed allowlist entry), CR/LF, malformed options | no        | no        |
| `invalid_message`         | The message failed validation (including a recipient that is not one bare address)                                                 | no        | no        |
| `recipient_not_allowed`   | Recipient not on `EMAIL_DEV_ALLOWED_RECIPIENTS` (section 3)                                                                        | no        | no        |
| `test_transport_required` | Resend mode in a test run without an injected transport                                                                            | no        | no        |
| `auth_failed`             | HTTP 401 or 403                                                                                                                    | no        | no        |
| `rejected`                | HTTP 400, 409, 422 or any other 4xx except 429                                                                                     | no        | no        |
| `rate_limited`            | HTTP 429 (`retryAfterSeconds` from a numeric `Retry-After`)                                                                        | yes       | no        |
| `provider_unavailable`    | HTTP 5xx                                                                                                                           | no        | yes       |
| `timeout`                 | The request was aborted by the timeout                                                                                             | no        | yes       |
| `network_error`           | `fetch` rejected for any other reason                                                                                              | no        | yes       |
| `bad_response`            | See the list below                                                                                                                 | no        | yes       |

`bad_response` covers every case where a request was made but the answer
cannot be used:

- a 2xx whose body is not JSON, or is JSON without a string `id` (for
  example `{}`, `{"id":42}`, `null` or a bare string);
- a 2xx whose body could not be read for a reason other than the timeout
  or an abort (the stream errored, or produced a chunk that is not bytes);
- an HTTP status outside 2xx, 4xx and 5xx (1xx, or a 3xx handed back by a
  transport that does not follow redirects);
- a transport that resolves to something that is not a response (no numeric
  `status`);
- any unexpected internal error after the request was started.

`status` is present whenever an HTTP response was received. Results never
contain provider body text, exception messages, headers or request config.

**Response body cleanup.** A 2xx body is read through a stream reader that
the adapter owns, not `Response.text()`. `text()` locks the stream with a
reader the adapter cannot reach, and `body.cancel()` on a locked stream only
rejects, so an abandoned body would stay open. When the shared timeout fires
during the body read, or the read fails, the adapter cancels its reader,
which cancels the underlying stream (so native `fetch` can release the
connection).
Every other response that is not read is cancelled too: non-2xx bodies, and
a response that a transport delivers only after the request already timed
out. Cancellation is best effort: it is never awaited (so it adds no time to
the budget and cannot block on a stream whose `cancel()` never settles), its
errors are swallowed (so no unhandled rejection), and it never changes the
result code. Decoding matches `Response.text()`: UTF-8, BOM stripped,
malformed bytes replaced with U+FFFD.

The request is sent with `redirect: 'error'`: a 3xx from the API is never
followed, so the API key, recipient and bodies are never re-sent to a redirect
target. With native `fetch` this surfaces as `network_error` (ambiguous).

A 2xx whose JSON has a string `id` is accepted, whatever the string (an empty
`id` included). A missing, non-string or unparseable `id` is `bad_response`.

## 2. Retryable and ambiguous

`retryable` and `ambiguous` are never both true.

- `retryable: true` (only `rate_limited`): Resend definitely did not accept the
  email and asked us to slow down. The caller may retry later, after
  `retryAfterSeconds` when present.
- `ambiguous: true`: the email may or may not have been accepted (the request
  may have reached Resend before the failure). A caller that decides to retry
  an ambiguous failure **must reuse the original idempotency key**, so Resend
  can deduplicate and the user does not get two emails. Callers that may
  retry should therefore always pass an `idempotencyKey`.
- An idempotency key cannot be added after the fact. If the original request
  was sent **without** an `idempotencyKey` and the result is ambiguous, there
  is no safe way to retry: a retry with a new key (or none) may send a second
  email. Either accept the risk of a duplicate, or do not retry. Pass a key on
  the first attempt whenever a retry might follow.
- Neither flag: do not retry without fixing the cause (config, message,
  allowlist, key).

Resend's idempotency rules, which a retry must follow to be deduplicated:

- **Original key.** Reuse the exact key from the first attempt. A new key is
  a new email.
- **Same payload.** Resend matches the key and the request body. Retrying
  with the same key but a different payload (another subject, body, sender,
  reply-to or recipient, including a template re-rendered with different
  values) fails with HTTP 409 `invalid_idempotent_request`, which this
  service maps to `rejected`. Keep the exact message from the first attempt.
- **24-hour window.** Resend keeps a key for 24 hours. After that, a retry
  with the same key is not guaranteed to be deduplicated and may send a
  second email. Do not retry an ambiguous failure older than 24 hours unless
  a duplicate is acceptable.
- **In-flight original.** If the first request is still being processed,
  a retry with the same key gets HTTP 409 `concurrent_idempotent_requests`
  (also `rejected` here). Resend says such a request is safe to retry later
  with the same key and payload.

A retry within the window, with the same key and payload, returns the
original result without sending again.

The service itself never retries. There is no queue or worker.

## 3. Configuration

Read lazily from the environment on every send (`server/email/config.js`).
Nothing is read at require time.

| Variable                       | Rules                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `EMAIL_DELIVERY`               | `resend`, `log` or `disabled`. Unset means `disabled`; set but empty is `invalid_config`.      |
| `RESEND_API_KEY`               | Resend mode only. Printable, non-whitespace ASCII only (U+0021 to U+007E). No prefix required. |
| `EMAIL_FROM`                   | Resend mode only. Exactly one mailbox: `address` or `Name <address>` (see below).              |
| `EMAIL_REPLY_TO`               | Optional. One bare address (see below), checked exactly as set.                                |
| `EMAIL_DEV_ALLOWED_RECIPIENTS` | Comma-separated bare addresses (see below). Empty or unset allows none.                        |
| `EMAIL_SMOKE_TO`               | Used only by `scripts/email-smoke.js`. One bare address (see below).                           |

Values are checked exactly as set; nothing is trimmed, except that recipient
values (`EMAIL_DEV_ALLOWED_RECIPIENTS` entries, `EMAIL_SMOKE_TO` and the
message `to`) have surrounding spaces trimmed and are lowercased after the
raw value has passed the character checks below.

Outcomes, in this order:

- CR or LF in any of `EMAIL_DELIVERY`, `RESEND_API_KEY`, `EMAIL_FROM`,
  `EMAIL_REPLY_TO`, `EMAIL_DEV_ALLOWED_RECIPIENTS` or `NODE_ENV`:
  `invalid_config`. This check runs on the raw values before the mode is read,
  so `disabled\n` is `invalid_config`, not `not_configured`, and
  `production\n` cannot slip past the production checks. (`EMAIL_SMOKE_TO` is
  checked the same way by the smoke script.)
- `EMAIL_DELIVERY` unset, or exactly `disabled`: `not_configured`. The first
  such send in a process logs at warning level; later ones log at info level
  (section 4).
- Any other `EMAIL_DELIVERY` that is not exactly `resend` or `log`:
  `invalid_config`. That includes an explicitly empty value
  (`EMAIL_DELIVERY=` in `.env`), a padded value such as `resend` with a
  leading or trailing space, and a different case such as `Resend`.
- `log` with `NODE_ENV=production`: `invalid_config`.
- Missing `RESEND_API_KEY` or `EMAIL_FROM` in resend mode: `not_configured`.
- Malformed `RESEND_API_KEY`, `EMAIL_FROM` or `EMAIL_REPLY_TO`: `invalid_config`.
- Any malformed nonempty `EMAIL_DEV_ALLOWED_RECIPIENTS` entry:
  `invalid_config` (resend mode, whatever `NODE_ENV` is). A malformed entry
  is never silently dropped.

**API key.** `RESEND_API_KEY` must match `/^[\x21-\x7e]+$/`: printable ASCII
with no spaces. NUL and other C0 controls, DEL, C1 controls, zero-width
spaces, bidi controls, typographic punctuation (such as an en dash or a
curly quote), emoji and every other non-ASCII character are
`invalid_config`, before any request is built and with no transport call.
The `re_` prefix is not required. Without this check, the native `Request`
throws on some such keys (NUL, characters above U+00FF), which would surface
as an ambiguous `network_error` after the transport was called, and sends
others unchanged (DEL, C1 controls).

**Bare address.** Passes `isValidEmail` (`server/modules/email.js`: at most
254 characters, exactly one `@`, local part of 1 to 64 characters, a dotted
domain, no whitespace), has no empty dot-separated component in the local
part or in the domain (no leading or trailing dot and no `..`, so
`a..b@example.test`, `.a@example.test`, `a.@example.test`,
`a@example..test` and `a@.example.test` are rejected; WW-02B.2) and
contains none of `< > ( ) [ ] \ , ; : "`, no
control character (C0, DEL, C1), no format character (bidi controls, zero
width spaces and joiners, byte order mark, soft hyphen), no lone surrogate
and no separator (no-break and other non-ASCII spaces, line and paragraph
separators). Non-ASCII letters are allowed, as before.

**Recipient syntax.** The message `to`, each `EMAIL_DEV_ALLOWED_RECIPIENTS`
entry and `EMAIL_SMOKE_TO` all use one check, `normalizeAddress`:

1. The raw value is rejected if it holds any character that a bare address
   forbids except U+0020 and the specials (so CR, LF, tab and every other
   control are rejected before anything is trimmed).
2. Surrounding spaces are trimmed and the value is lowercased.
3. The result must be a bare address.

So display names (`Name <a@example.com>`), angle brackets
(`<a@example.com>`), quoted local parts, address lists (`a@example.com,
b@example.com`, `a;b@example.com`) and comments are all rejected: the
message `to` as `invalid_message`, the other two as `invalid_config`.
`EMAIL_DEV_ALLOWED_RECIPIENTS` is split on commas first; entries that are
empty or only spaces are skipped, so an unset, empty, all-spaces or
all-commas list is valid and authorizes nobody.

**Sender syntax.** The supported mailbox syntax is deliberately
conservative and does not implement the full RFC 5322 grammar.
`EMAIL_FROM` must be exactly one mailbox, in one of two forms:

- an address: a bare address, or one with a quoted local part such as
  `"wander team"@example.com` (the domain follows the bare-address rules,
  including no empty labels; the quoted local part is not split on dots;
  local part at most 64 characters, whole address at most 254);
- `Display Name <address>`: a non-empty display name, optional spaces, then
  one address in angle brackets, with nothing after `>`. The name is one or
  more words separated by U+0020 spaces. Each word is either plain text
  (letters, digits, ``! # $ % & ' * + - / = ? ^ _ ` { | } ~``, non-ASCII
  characters, and `.` after the first character, as in `J. Smith`) or a
  quoted string (`"WanderWise, Inc."`) with `\"` and `\\` as escapes. A
  quoted string must be separated from a neighboring word by a space (it may
  be followed directly by `<`).

The whole `EMAIL_FROM` value may not contain control characters, lone
surrogates, separators other than U+0020, or format characters other than
ZERO WIDTH NON-JOINER and ZERO WIDTH JOINER (U+200C, U+200D, which Persian
and Indic names and emoji sequences need). Bidi controls (U+200E, U+200F,
U+202A to U+202E, U+2066 to U+2069, U+061C) are always rejected, inside
quotes too. The address part follows the bare-address rules, so ZWNJ and ZWJ
are rejected there.

So `a@example.com, b@example.com`, `a@example.com, Name <b@example.com>`,
`WanderWise, Inc. <a@example.com>` (comma outside quotes),
`"Unclosed <a@example.com>`, `Wander"Wise" <a@example.com>`,
`"Wise"Team <a@example.com>` and `"Wander""Wise" <a@example.com>` are all
`invalid_config`. Leading spaces, tabs and other control characters are
never allowed. Names such as `Équipe Zoë`, `東京 旅行`, `فريق السفر` and
`WanderWise "Trips" Team` are accepted.

`EMAIL_REPLY_TO` is a bare address only, checked exactly as set (not
trimmed), so `<help@example.com>`, `Help <help@example.com>`, quoted local
parts and padded values are all `invalid_config`.

**Provider compatibility.** This parser decides only what the service will
send. No sender form has been tested against Resend by this change, and
passing this parser does not mean Resend accepts the value or displays it
unchanged. The plain `address` and `Name <address>` forms are the intended
ones. Quoted display names, `obs-phrase` dots, non-ASCII names and quoted
local parts have not been tested against Resend; before relying on one,
check it with the manual smoke procedure (section 8). Recipients are always
sent as one lowercased bare address in a one-element `to` array.

**Recipient allowlist.** Whenever `NODE_ENV` is not exactly `production`, or
the caller passes `enforceAllowlist: true`, a Resend send to a recipient that
is not on `EMAIL_DEV_ALLOWED_RECIPIENTS` returns `recipient_not_allowed`
before any network activity. Comparison uses normalized addresses, so case
and surrounding spaces do not matter (other whitespace is rejected).

Order of checks on each send: options, test-mode hard stop, config, message,
log mode, allowlist, then the single request.

## 4. Logging rules

Each send logs exactly one structured record and nothing else, for example:

```
[email] send {"mode":"resend","outcome":"accepted","status":200,"durationMs":143,"idSha256":"..."}
```

It holds only the mode (`resend`, `log` or `disabled`), the outcome code
(`accepted`, `logged` or a failure code), the HTTP status (or `null`), the
duration in milliseconds, and, when accepted, a digest of the provider id.

The raw provider id is never logged. An accepted send logs only `idSha256`:
the SHA-256 hex digest of `JSON.stringify(id)` (UTF-8), computed by
`providerIdDigest()` in `emailService.js`. Hashing the JSON form keeps ids that
differ only in lone surrogates distinct (plain UTF-8 encoding would turn each
lone surrogate into U+FFFD). To correlate a log line with a result, hash the
`id` from the result with `providerIdDigest`. The digest is for correlation,
not confidentiality: anyone who has a candidate id can hash it and compare.
The result itself always carries the exact original id. The record is encoded
as ASCII-only JSON (`safeJson.js`): any character outside printable ASCII is a
`\uXXXX` escape, so no value can add a line or a terminal escape sequence.

Records go to `console` unless the caller passes a `logger` (section 1).

Level: successes are `info`, failures are `warn`, except that a disabled-mode
`not_configured` is `warn` only the first time in a process and `info` after
that. A `not_configured` in resend mode (missing key or sender) is `warn` every
time.

Logs never include the API key, recipients, sender or reply-to values,
subjects, text or HTML bodies, rendered templates, idempotency keys, URLs,
template parameters, provider response bodies, exception messages, request
headers or request config. Log mode follows the same rules: it does not print
the message. Callers must follow the same rules when they log results.

## 5. Tests: transport rule

When `process.env.VITEST` is set or `NODE_ENV === 'test'` (in the real or the
injected environment), a Resend-mode send without `options.transport` returns
`test_transport_required`. This check runs before config validation, the
production check and the allowlist, so inherited production-like variables
cannot cause a real request. The service never falls back to
`globalThis.fetch` in a test run.

Tests inject a `fetch`-compatible function that returns real `Response`
objects, rejects or waits for the abort signal. See
`server/__tests__/email-service.test.mjs`.

## 6. Templates

One pure module per template in `server/email/templates/`, exporting
`render(params)` and returning `{ subject, text, html }`. Templates:

- never read the environment, send or log
- pass user-supplied values through `toSingleLine` before they can reach the
  subject. It makes the value well-formed (`toWellFormed`: every lone
  surrogate becomes U+FFFD), replaces C0 controls (CR and LF included), DEL
  and C1 controls with spaces, and collapses whitespace. International
  characters and emoji are kept.
- shorten single-line values with `truncate(value, max)`, which counts code
  points, never with `String.prototype.slice`, which can split a surrogate
  pair (an emoji) and leave a malformed subject. `testNotice.js` keeps at
  most 80 code points of the display name. A grapheme made of several code
  points (a flag, a ZWJ family emoji, a letter with combining marks) can
  still be cut between its code points; the result stays well-formed.
- build HTML with `renderLayout` from `layout.js`, which makes every value
  well-formed and escapes it with `escapeHtml` (`& < > " '`) for the HTML
  part, and makes it well-formed for the text part; never pass pre-built HTML
  containing user data
- always produce a plain-text part

`testNotice.js` is the example. `emailVerification.js` (WW-02B.2) follows the
same pattern. Recovery, notification and invitation templates will too.

`renderLayout` takes an optional `action: { label, url }`. The URL must be an
absolute `http:` or `https:` URL of printable ASCII (anything else throws a
`TypeError`). It is attribute-escaped in the HTML link and printed on its own
line in the text part. Without `action` the output is byte-for-byte what it
was before WW-02B.2 (a test pins it).

## 7. Owner prerequisites

Before any real send:

1. Create a Resend account.
2. Add and verify a sending domain in Resend, with the SPF and DKIM DNS
   records Resend provides (DNS changes are made by the owner, not by this
   change).
3. Create a **sending-only** API key (Resend "Sending access", restricted to
   that domain). Never use a full-access key.
4. Choose `EMAIL_FROM` on the verified domain, for example
   `WanderWise <notifications@your-verified-domain>`.
5. Choose one authorized test inbox that you control. Put it in both
   `EMAIL_SMOKE_TO` and `EMAIL_DEV_ALLOWED_RECIPIENTS`.

Keep all of these in your local `.env` or in Fly secrets, never in source
control.

## 8. Manual smoke procedure

Never run `--send` from automated validation or CI.

1. Set in your local `.env`: `EMAIL_DELIVERY=resend`, `RESEND_API_KEY`,
   `EMAIL_FROM`, optionally `EMAIL_REPLY_TO`, `EMAIL_DEV_ALLOWED_RECIPIENTS`
   and `EMAIL_SMOKE_TO`.
2. Dry run (no network call):

   ```sh
   node scripts/email-smoke.js
   ```

   Expect `{"code":"ready","accepted":false,"id":null}`. Any other code names the problem
   (for example `recipient_not_allowed` if `EMAIL_SMOKE_TO` is not on the
   allowlist); the script exits non-zero.

3. Send one test notice:

   ```sh
   node scripts/email-smoke.js --send
   ```

   The script refuses unless `EMAIL_DELIVERY=resend`, `EMAIL_SMOKE_TO` is one
   bare address (section 3, "Recipient syntax"), every allowlist entry is
   well-formed and `EMAIL_SMOKE_TO` is on `EMAIL_DEV_ALLOWED_RECIPIENTS`, whatever
   `NODE_ENV` is (it sends with `enforceAllowlist: true`). Expect
   `{"code":"accepted","accepted":true,"id":"<provider id>"}`.

   **Rerunning `--send` can send a duplicate.** Every run generates a new
   random idempotency key (`smoke-<uuid>`) and the key is never printed, so a
   rerun is a new email to Resend, never a deduplicated retry. If a run ends
   with an ambiguous code (`timeout`, `network_error`, `provider_unavailable`
   or `bad_response`), the first email may already have been accepted: check
   the test inbox and the Resend dashboard before running `--send` again, and
   expect a possible second copy if you do.

4. Check the test inbox: the "WanderWise test notice" should arrive, and both
   the HTML and the plain-text parts should render. No other address should
   receive mail. `accepted=true` alone does not prove delivery.

The script prints only the outcome code, the accepted flag and the provider
id, as one line of ASCII-only JSON (so an id containing a line break or a
terminal control character is escaped, and `JSON.parse` recovers it exactly).
It exits non-zero on any failure. `EMAIL_SMOKE_TO` is checked for CR, LF and
every other forbidden character before it is normalized. Requiring the script does nothing; it loads `.env` and
runs only when executed directly.

## 9. Contract amendments (WW-02B.1)

The owner authorized these amendments while remediating the independent
security audit (findings AG-1 to AG-6). They change the contract described
above; the original task definition and earlier reports are unchanged.

1. `RESEND_API_KEY` must contain only printable, non-whitespace ASCII
   characters (`/^[\x21-\x7e]+$/`). The `re_` prefix is not required. A
   malformed key is `invalid_config` with no transport call (section 3).
2. Message recipients, `EMAIL_DEV_ALLOWED_RECIPIENTS` entries and
   `EMAIL_SMOKE_TO` must each be one valid bare address (section 3,
   "Recipient syntax").
3. A malformed nonempty allowlist entry is `invalid_config`; it is no longer
   silently discarded. An unset or empty allowlist still authorizes nobody.
4. Provider ids are always hashed in operational logs, as `idSha256`, the
   SHA-256 hex digest of `JSON.stringify(id)`. The original id remains in
   the successful result (section 4).
5. The optional per-call `logger` option is part of the interface
   (section 1).
6. An explicitly empty `EMAIL_DELIVERY` is `invalid_config`; an unset
   `EMAIL_DELIVERY` means disabled (section 3).
7. An `idempotencyKey` with a leading or trailing space is `invalid_message`
   and is never trimmed, so HTTP header normalization cannot collapse two
   distinct keys into one (section 1).
8. The local `EMAIL_FROM` parser supports quoted local parts (section 3,
   "Sender syntax"). Live Resend compatibility for quoted local parts and
   other unusual mailbox formats is explicitly unverified (section 3,
   "Provider compatibility").

`server/modules/email.js` and registration and profile email handling are
unchanged: the stricter recipient rules apply only inside `server/email/`
and the smoke script.

## 10. Acceptance record (WW-02B.1)

Automated validation, reported by the independent reviews and reproduced at
release preparation against base commit `834efb5`:

- `npx vitest run server/__tests__/email-service.test.mjs`: 416 tests passed.
- `npx vitest run`: 637 tests passed across 12 test files.
- `npm run lint`: 0 errors, 27 warnings, all in unchanged frontend files.
- Prettier on the changed files: passes.
- `npm run format:check`: fails only on the unchanged baseline files
  `CLAUDE.md` and `docs/ai-plan.md`.
- `npm run build`: succeeds.

Independent review:

- All six Antigravity security audit findings (AG-1 to AG-6) were
  independently verified as remediated by Codex.
- The final Codex release-readiness review found no release blockers for
  controlled, owner-operated AC-14 acceptance testing.

Manual acceptance (AC-14): **passed**, confirmed by the owner on
2026-12-10.

- Dry run (`node scripts/email-smoke.js`): completed successfully.
- Live send (`node scripts/email-smoke.js --send`): succeeded. The message
  was received in the owner's authorized test inbox on 2026-12-10 at about
  6:35 PM Central.
- Sender identity and subject were correct, and only the authorized test
  recipient was targeted.
- The HTML part rendered correctly.
- Owner inspection of the raw message source: SPF pass, DKIM pass, DMARC
  pass; MIME type `multipart/alternative` with both `text/plain` and
  `text/html` parts holding the expected test notice.

The recipient address, full message headers, message and provider
identifiers, and authentication signatures are deliberately not recorded in
the repository.

The owner ratified all eight contract amendments (section 9) and accepted
the deferred technical debt (section 11).

## 11. Deferred work

### WW-02B.2 prerequisites (resolved)

**Status: both resolved in WW-02B.2**, before the email service was
connected to its first route. Prerequisite 1 is enforced in `validateMessage`
(`server/email/emailService.js`, section 1 `subject` / `text` / `html`
rules); prerequisite 2 in the bare-address check (`server/email/config.js`,
section 3 "Bare address"), which every recipient, `EMAIL_FROM` form,
`EMAIL_REPLY_TO`, allowlist entry and `EMAIL_SMOKE_TO` goes through.
`server/modules/email.js` and `src/utils/email.js` are unchanged, so
registration and profile rules are unchanged. Regression tests are in
`server/__tests__/email-service.test.mjs`. The original requirements follow.

Both defects were confirmed by the final Codex review as non-blocking for
the controlled AC-14 test. Both **must** be fixed before the email service
is connected to any application route. They are prerequisites, not optional
enhancements.

**Prerequisite 1: direct message validation.** Direct `sendEmail` callers
can currently pass ill-formed Unicode (lone surrogates) in `subject`, `text`
or `html`, and a `subject` can contain C1 controls and explicit bidi
override characters. WW-02B.2 must:

- reject ill-formed Unicode in `subject`, `text` and `html`;
- reject prohibited control characters and explicit bidi override
  characters in `subject`;
- keep legitimate international text, body line breaks, ordinary RTL
  characters, combining marks, joiners and emoji working;
- add deterministic regression tests.

**Prerequisite 2: empty mailbox components.** The shared mailbox parser
accepts malformed addresses such as `a..b@example.test` and
`a@example..test`. WW-02B.2 must:

- reject empty dot-separated components in unquoted local parts and in
  domain labels;
- apply the same rule to message recipients, `EMAIL_FROM`,
  `EMAIL_REPLY_TO`, `EMAIL_DEV_ALLOWED_RECIPIENTS` and the smoke preflight
  (`EMAIL_SMOKE_TO`);
- add deterministic regression tests.

### Other non-blocking technical debt

- `FAILURE_FLAGS` in `server/email/results.js` is an exported mutable
  object; a caller could change the `retryable` / `ambiguous` flags.
- Preexisting repository formatting violations in `CLAUDE.md` and
  `docs/ai-plan.md`.
- Live Resend compatibility for unusual mailbox formats (amendment 8) is
  unverified.
