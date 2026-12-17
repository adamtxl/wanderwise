# Email verification (WW-02B.2)

Backend email verification for signed-in users. A user asks for a
verification email; the email carries a single-use link; opening the link
lets the frontend post the token back, which sets `"user".email_verified_at`.

**Status:** implemented and **off by default** behind
`EMAIL_VERIFICATION_ENABLED`. Production activation is not part of WW-02B.2
(see [Activation](#11-activation-sequence-and-checklist)). Owner manual
acceptance (AC-20) is **pending**, and under proposed amendment D1
(section 14) it is mandatory before activation.

Related: [transactional-email.md](transactional-email.md) (the email service
this uses) and [user-profile-email.md](user-profile-email.md) (migration 004,
which added `email_verified_at`).

## 1. Architecture

| File                                             | Role                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `server/routes/email-verification.router.js`     | `createEmailVerificationRouter`: both endpoints, the flag gate, the body-error handler |
| `server/modules/email-verification.js`           | Tokens, SQL, limits, redemption, sweep. Receives its database; loads no pool, no email |
| `server/modules/ip-rate-limit.js`                | Bounded in-memory sliding-window limiter and the one `clientKey(req)`                  |
| `server/modules/app-origin.js`                   | Reads and validates `APP_ORIGIN`; builds the link                                      |
| `server/modules/expected-account.js`             | `requireExpectedAccount`, moved unchanged from `user.router.js`                        |
| `server/email/templates/emailVerification.js`    | The email (pure `render`)                                                              |
| `server/app.js`                                  | `createApp`: the middleware stack, in order                                            |
| `migrations/005_email_verification.sql`          | Tables, indexes, trigger                                                               |
| `migrations/005_email_verification.rollback.sql` | Reverse script, never applied automatically                                            |
| `scripts/verify-synthetic-db.js`                 | Owner preflight for the manual acceptance                                              |

`createEmailVerificationRouter({ pool, sendEmail, env, transport? })` returns
`{ router, bodyErrorHandler, disabledGate, errorHandler }`. They share one
`/confirm` IP limiter, one `/request` IP limiter, one single-flight sweep
state, one `clientKey` and one flag reader. `server/server.js` builds one instance per
process with the real pool and the real `sendEmail`.

The router file is the only file outside `server/email` that loads
`server/email`, and it loads only `emailService.js` and
`templates/emailVerification.js`. A test enforces this.

### Middleware order (`server/app.js`)

Two WP-01 layers come before everything below:

- the WP-01C shutdown gate (`server/modules/shutdown.js`), first of all, so
  requests that arrive after SIGTERM get a generic 503 before any health,
  session, auth or database work;
- `GET /healthz`, `GET /livez` and `GET /readyz` (health contract v2,
  WP-02H.3B, docs/health-contract.md; one `mountHealthRoute` call from
  `server/modules/health.js`), before `cors`, the session and passport, so
  health checks need no session and create none. `/readyz` authenticates
  with its own readiness token, never the session.

`createApp` takes the shared `pool` for health v2 and an optional
`shutdownGate` (default: the module-level gate). Mounting health v2 starts
its startup database verification (one check, with bounded retries until it
latches); `getHealthChecks(app)` returns those handlers. `server/server.js`
keeps the process lifecycle: it passes the one shared pool to `createApp`
and to the verification router, calls `app.listen`, then
`registerShutdownHandlers({ server, pool, stopHealthChecks: getHealthChecks(app).stop })`.
On SIGTERM or SIGINT, shutdown stops startup verification retries first,
then drains, closes the server and closes the pool within the existing
WP-01C deadlines.

1. `cors` (origin `http://localhost:5173`, credentials, unchanged), except
   that it does not end `OPTIONS` on the verification paths itself (below)
2. `express.json()`
3. `express.urlencoded({ extended: true })`
4. `app.use('/api/user/email-verification', bodyErrorHandler)`
5. `app.use('/api/user/email-verification', disabledGate)`
6. `express.static(buildDir)`
7. `trust proxy` 1 when `NODE_ENV === 'production'`
8. session
9. `passport.initialize()`, `passport.session()`
10. the verification router at `/api/user/email-verification`, then its
    `errorHandler` at the same path
11. the existing twelve routers, in their existing order and paths
12. the catch-all `GET *` serving `path.join(buildDir, 'index.html')`

`buildDir` defaults to `<repo>/build`, computed from `server/app.js`, so the
server can be started from any working directory. `server/server.js` calls
`require('dotenv').config()` before it requires `./app`,
`./modules/session-middleware` or `./strategies/user.strategy`, because
`pool.js` and the session middleware read the environment as soon as they
load. dotenv reads only `<cwd>/.env`.

### The flag-off gate ahead of the session

`EMAIL_VERIFICATION_ENABLED` is read from the injected env on every request.
Unless it is exactly `true` (not `TRUE`, `1` or `true `), every method on both
paths gets `404 {code:'NOT_FOUND'}`, from `disabledGate` (well-formed
requests) or `bodyErrorHandler` (parser errors). Both run before
`express.static` and before the session middleware, so a disabled request
never reaches the PostgreSQL session store, even with a session cookie,
never touches the database, the IP limiters, the template, the sweep or the
email service. The router checks the flag again as a second safeguard.
Neither entry changes any other path.

This includes `OPTIONS`, plain or a browser CORS preflight: layer 1 passes
`OPTIONS` on these two paths on instead of answering it with its own `204`,
so it gets the same `404` (flag off) or `405` (flag on) with both security
headers as every other method. CORS is unchanged on every other path, and
non-`OPTIONS` responses on these paths keep their CORS headers. No CORS
exception is needed: the frontend calls the API same-origin (the Vite dev
server proxies `/api`, and in production this server serves the frontend),
so browsers send no preflight to these paths.

### With the flag on, still ahead of the session

`disabledGate` also answers, before `express.static`, the session store and
passport:

- any method other than `POST` on either path (`405`, `Allow: POST`);
- on `POST /confirm`: the IP limit (`429`) and the token validation
  (`400 INVALID_TOKEN`), so a signed-in cookie with an invalid or missing
  token never reaches the session store, passport or SQL. A request that passes is
  marked, and the router does not count its IP attempt a second time.

Only `POST /request` and a `POST /confirm` carrying a canonical token reach
the session. Route matching is the same as Express's: case-insensitive, with
one optional trailing slash (`/Confirm` and `/confirm/` are `/confirm`).

`errorHandler` turns a failure upstream of the router on either path (the
session store, passport, or an error `bodyErrorHandler` passed on) into
`500 SERVER_ERROR` with both headers, logging only the outcome line and
`logDbError`'s code and constraint. Errors on other paths reach Express's
default handler as before.

## 2. API

Error bodies are `{ code, message }`. Every response on both paths sets
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`. No response
contains a token, hash, URL, recipient address or account detail. With the
flag on, any method other than `POST` gets `405` with `Allow: POST` and
touches no state (`?token=` in a URL is never read).

### `POST /api/user/email-verification/request`

Authenticated (`rejectUnauthenticated`, preceded by a check that gives the
JSON `401` body) and requires the
`X-Expected-User-Id` header to equal the signed-in user id
(`requireExpectedAccount`). The body is ignored: the recipient is always the
stored email of `req.user.id`.

| Status | Body                                          | When                                                                                                                               |
| ------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 202    | `{status:'accepted', expiresInMinutes:30}`    | The provider accepted the email                                                                                                    |
| 202    | `{status:'logged', expiresInMinutes:30}`      | `EMAIL_DELIVERY=log` (non-production)                                                                                              |
| 202    | `{status:'unconfirmed', expiresInMinutes:30}` | Ambiguous send (`timeout`, `network_error`, `provider_unavailable`, `bad_response`)                                                |
| 200    | `{status:'already_verified'}`                 | Already verified; no token, no slot                                                                                                |
| 400    | `INVALID_REQUEST`                             | Body parser error only                                                                                                             |
| 401    | `UNAUTHENTICATED`                             | Not signed in (`{code:'UNAUTHENTICATED', message:'Sign in to continue'}`)                                                          |
| 428    | `ACCOUNT_REQUIRED`                            | No `X-Expected-User-Id`                                                                                                            |
| 412    | `ACCOUNT_CHANGED`                             | Header does not match the session user                                                                                             |
| 404    | `NOT_FOUND`                                   | No user row, or the flag is off                                                                                                    |
| 409    | `EMAIL_REQUIRED`                              | No email on the account                                                                                                            |
| 422    | `EMAIL_UNSUPPORTED`                           | The stored email fails the email service's strict address rule                                                                     |
| 429    | `TOO_MANY_REQUESTS` + `Retry-After`           | Account limit or IP limit                                                                                                          |
| 502    | `EMAIL_SEND_FAILED`                           | `auth_failed`, `rejected`                                                                                                          |
| 503    | `EMAIL_SEND_FAILED` + `Retry-After`           | Provider `rate_limited` (provider value, including 0, capped at 3600; 60 when absent)                                              |
| 503    | `EMAIL_UNAVAILABLE`                           | Config or `APP_ORIGIN` invalid (preflight), `not_configured`, `invalid_config`, `test_transport_required`, `recipient_not_allowed` |
| 500    | `SERVER_ERROR`                                | Database error, `invalid_message`, template failure                                                                                |

No response says "sent" or "delivered": acceptance by the provider is not
inbox delivery.

### `POST /api/user/email-verification/confirm`

**Intentionally unauthenticated**, a documented exception to the CLAUDE.md
rule that every route uses `rejectUnauthenticated`: the link may be opened in
a browser that is signed out, or signed in as someone else. It never calls
`req.login` / `req.logIn` and never writes `req.session`; it verifies only
the token's own user and never changes who the browser is signed in as.

Request: `Content-Type: application/json`, body `{ "token": "<43 chars>" }`.
Extra fields are ignored.

| Status | Body                  | When                                                                                                                            |
| ------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 200    | `{status:'verified'}` | Token valid; `email_verified_at` set (kept if already set)                                                                      |
| 400    | `INVALID_TOKEN`       | One identical body for missing, malformed, oversized, wrongly typed, unknown, expired, consumed, replaced or invalidated tokens |
| 429    | `TOO_MANY_REQUESTS`   | IP limit                                                                                                                        |
| 500    | `SERVER_ERROR`        | Database error                                                                                                                  |

A non-JSON content type (including form-encoded and `text/plain`), a body
that is not a plain object, or a token that is not canonical gets the 400
without any SQL.

### Logging

At most one line per request: `[email-verification] {"route":...,"outcome":...}`,
plus `logDbError` (code and constraint only) for database errors. Never raw
tokens, hashes, URLs, recipients, email contents, idempotency keys, provider
ids, request bodies, parser messages or stacks. `sendEmail` uses its own
redacting logger.

## 3. Token lifecycle

- A token is `crypto.randomBytes(32)` as base64url without padding: 43
  characters, the last one of `AEIMQUYcgkosw048` (the 4 spare bits are zero).
  Input is looked up only if it matches
  `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$` and survives a base64url decode and
  re-encode unchanged.
- Only `sha256(token)` (32 bytes, `bytea`) is stored, in
  `email_verification_tokens.token_hash`. The raw token exists only in memory
  long enough to build the link `APP_ORIGIN + '/verify-email#token=' + token`.
  It is in the URL fragment, which browsers never send to a server or in a
  `Referer` header.
- One row per user (`user_id` is the primary key). A new request replaces the
  previous token. Tokens expire 30 minutes after issue and are single use.
- The token stores the email it was issued for. Any `UPDATE` that changes
  `"user".email` (including to `NULL`, or away and back) deletes the token
  (005 trigger), and redemption also requires the current email to equal the
  token's email. Deleting the user deletes the token and request rows
  (`ON DELETE CASCADE`).

**Lock order, everywhere:** the `"user"` row first (`SELECT ... FOR UPDATE`),
then token or request rows. This covers issuance, redemption, the
compensating delete, profile email changes (the `UPDATE` plus the `AFTER`
trigger) and user deletion (the cascade). The only exception is the sweep,
which locks only token and request rows with `SKIP LOCKED`, so it never waits
and cannot take part in a deadlock.

### Issuance (`/request`)

1. Flag check.
2. Preflight, no database: `readEmailConfig(env).ok` and a valid `APP_ORIGIN`,
   else 503 `EMAIL_UNAVAILABLE`.
3. `BEGIN; SET LOCAL lock_timeout = '5s'; SELECT email, email_verified_at FROM "user" WHERE id = $1 FOR UPDATE`.
   No row: 404. `NULL` email: 409. Verified: 200 `already_verified`. Fails
   the strict address rule: 422. Each of these rolls back and writes nothing.
4. `t = clock_timestamp()`, read once, as exact UTC text with all six
   fractional digits (`to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`). It is
   passed back unchanged as `$2::timestamptz`, never parsed in JavaScript
   (a `Date` keeps only milliseconds), so every comparison and write uses
   the database value to the microsecond. Delete this user's request rows
   with `requested_at <= t - 1 hour`. In one statement over
   `(t - 1 hour, t]`, PostgreSQL returns the count, whether
   `max(requested_at) > t - 60 seconds`, and both waits as
   `ceil(extract(epoch FROM ...))`. If cooling down or count `>= 5`: roll
   back (nothing written) and return 429; JavaScript only clamps the
   whole-second waits.
5. Insert a request row at `t`; upsert the token with `created_at = t`,
   `expires_at = t + 30 minutes`. `COMMIT` and release the client.
6. Only then call `sendEmail` once, with a fresh idempotency key. No
   transaction, row lock or pooled client is held during the send, and the
   send is never retried.
7. After the response is written, trigger the sweep (section 6).

### Redemption (`/confirm`)

1. Flag check. 2. IP limiter. 3. Validation (no SQL). Steps 2 and 3 run in
   `disabledGate`, ahead of the session; the router repeats them only when
   it is mounted without the gate, and never counts one request twice.
2. `h = sha256(token)`. Unlocked lookup of `user_id` by `token_hash` (not
   authoritative; only says which user row to lock). No row: 400.
3. `BEGIN; SET LOCAL lock_timeout = '5s'; SELECT email FROM "user" WHERE id = $uid FOR UPDATE`. No row: 400.
4. `DELETE ... WHERE user_id = $uid AND token_hash = $h RETURNING email, clock_timestamp() < expires_at AS live`.
   No row (consumed or replaced while waiting): 400.
5. Not live, or the user's email `IS DISTINCT FROM` the token's email:
   `COMMIT` (the token is spent) and 400.
6. `UPDATE "user" SET email_verified_at = COALESCE(email_verified_at, clock_timestamp()) WHERE id = $uid AND email = $tokenEmail`.
   `rowCount` must be 1, else roll back and 500. `COMMIT`, 200.

Any error after `BEGIN` rolls everything back, so a token is never consumed
without the update.

## 4. Failure semantics

| Send result                                                                            | Response                | Token               | Slot |
| -------------------------------------------------------------------------------------- | ----------------------- | ------------------- | ---- |
| accepted                                                                               | 202 `accepted`          | kept                | used |
| log mode                                                                               | 202 `logged`            | kept                | used |
| `timeout`, `network_error`, `provider_unavailable`, `bad_response`                     | 202 `unconfirmed`       | kept, never retried | used |
| `not_configured`, `invalid_config`, `test_transport_required`, `recipient_not_allowed` | 503 `EMAIL_UNAVAILABLE` | deleted             | used |
| `auth_failed`, `rejected`                                                              | 502 `EMAIL_SEND_FAILED` | deleted             | used |
| `rate_limited`                                                                         | 503 `EMAIL_SEND_FAILED` | deleted             | used |
| `invalid_message`                                                                      | 500 `SERVER_ERROR`      | deleted             | used |

"Deleted" is a compensating transaction:
`BEGIN; SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE; DELETE FROM email_verification_tokens WHERE user_id = $1 AND token_hash = $2; COMMIT`.
It matches the exact token this request created, so it never deletes a newer
replacement issued by a later request.

**Compensating-delete failure (residual risk).** If the compensating delete
itself fails, it is rolled back, logged through `logDbError` only, and the
original failure response is returned unchanged. The token then stays
redeemable until its 30-minute expiry. A "definite failure" is the provider's
classification, not proof that nothing was delivered. If the provider did
deliver the email anyway, the link could still verify the account, but only
for the account's current email, which is the address the user asked to
verify, because redemption requires the stored email to equal the token's
email. This is a residual risk, accepted and documented here; it is not
claimed to be harmless.

**Delayed emails.** An email can arrive after its token was already
invalidated: by a later request (replacement), by an email change or
removal, by redemption, or by expiry. Such a link gets the same 400
`INVALID_TOKEN`; the user requests a new email. An ambiguous send that
actually went out leaves a valid link, which is why its token is kept.

## 5. Limits

| Limit                | Where      | Value              | Persists across restarts and instances |
| -------------------- | ---------- | ------------------ | -------------------------------------- |
| Per account cooldown | PostgreSQL | 1 per 60 seconds   | Yes                                    |
| Per account hourly   | PostgreSQL | 5 per rolling hour | Yes                                    |
| Per IP, `/request`   | Memory     | 20 per hour        | No                                     |
| Per IP, `/confirm`   | Memory     | 30 per 15 minutes  | No                                     |

The account limits use database time (`t` above) and rows in
`email_verification_requests`, so they hold across restarts and across
instances. A request is allowed when the newest counted request is 60 or more
seconds old; the 6th request in `(t - 1 hour, t]` is refused. `Retry-After` is
the larger of `ceil(60 - newest age)` (1 to 60) and `ceil(3600 - oldest age)`
(1 to 3600). A 429 writes nothing. A slot is used once a token is committed,
whatever the send result; preflight failures, a missing email, an
already-verified account and an unsupported address use none.

The IP limits are **secondary**: per process, lost on restart, bounded at
10,000 keys, and when full the least recently used key is evicted (fail
open), so a many-address attacker cannot lock everyone out. Tokens are 256
bits, so guessing is not the threat they address. `/request` is checked after
authentication and the account header; `/confirm` before body validation, in
`disabledGate` (or the router, when mounted without the gate) and in
`bodyErrorHandler`, exactly once per request. They share one limiter
instance and one `clientKey`, so malformed and well-formed attempts from one client draw
on one budget. IPv6 addresses are keyed by their /64 prefix.

## 6. Cleanup (bounded, single-flight)

No worker or scheduler. Two parts:

- Inside issuance, under the user lock, the user's own request rows at or
  before `t - 1 hour` are deleted. Each user therefore keeps at most five
  rows, and the token table holds at most one row per user.
- After the response to a committed issuance has been written (`res`
  `finish`), whatever the send result, a global sweep starts and is not awaited. In its own transaction with
  `statement_timeout = '2s'` and `lock_timeout = '500ms'`, it deletes at most
  100 request rows older than `now() - 2 hours` and at most 100 expired token
  rows, each through `IN (SELECT ... LIMIT 100 FOR UPDATE SKIP LOCKED)`.
  Errors are logged through `logDbError` only.

Single-flight: each router instance (one per process) holds one in-flight
flag, set before `pool.connect`. A trigger while a sweep is running, or
waiting for a connection, is skipped, not queued, so a process uses at most
one pooled connection for sweeping. The flag is cleared in `finally`. A sweep
that never settles disables further sweeps in that process until it settles;
`statement_timeout` and `lock_timeout` bound the database side.

The sweep never changes a response's status, body or latency. It is **growth
control during traffic, not prompt removal**: with no issuance traffic,
expired rows stay until the next request. Because the account window is one
hour and the sweep threshold two hours, it cannot remove history the limits
still need, and it never deletes an unexpired token.

## 7. Client IP trust

The IP limiters key on `req.ip` only and never read `X-Forwarded-For`
themselves. In production `createApp` sets `trust proxy` to 1, so `req.ip` is
the rightmost `X-Forwarded-For` entry, the address Fly's edge proxy appends;
entries a client adds on the left are ignored (tested through `createApp`).
Outside production, `trust proxy` is off and `req.ip` is the socket address,
so everything through the Vite dev proxy shares `127.0.0.1`.

That Fly's proxy always appends the real client address, and that the app is
reachable only through Fly's proxy, is an assumption that **has not been
verified locally**. If either is false, a client could choose its own IP key.
It is an activation check (section 11, item 5). The account limits in the
database do not depend on it.

## 8. Configuration

| Variable                     | Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EMAIL_VERIFICATION_ENABLED` | On only when exactly `true`. Read on every request.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `APP_ORIGIN`                 | An origin with no path, query, fragment or credentials, printable ASCII only (punycode for international hosts). `https` in production; `http` only for `localhost`, `127.0.0.1` or `[::1]` outside production. Equivalent spellings (any case, a default port, one trailing `/`) are accepted and the link uses the canonical `url.origin`. Missing or invalid: `/request` returns 503 before any token is created. Never derived from `Host` or `X-Forwarded-*`. |
| `EMAIL_*`, `RESEND_API_KEY`  | As in [transactional-email.md](transactional-email.md).                                                                                                                                                                                                                                                                                                                                                                                                            |

### Effective flag check

A list of Fly secret names does not show the flag's effective value: the
variable can also come from a machine's config (`fly.toml` `[env]` or a
per-machine setting), and a listed secret's value is not shown. What counts
is the environment of each running server. The read-only check is
`scripts/email-verification-flag-state.sh` (owner-run; it prints machine
ids, states and classifications only: never the value, any other variable,
digests or credentials):

- `runtime` (before and after a deploy): for each started machine,
  `fly ssh console --machine <id> -C 'node -e "<fixed classifier>" <nonce>'`.
  The classifier runs on the machine, reads only that one variable and
  prints exactly one line, `WWFLAG:<nonce>:unset`, `...:set-not-true` or
  `...:true`, with a fresh random nonce per call; the value itself never
  leaves the machine. Any other output (an old-format value, an error
  message, another nonce, extra text, more than one line, a failed ssh) is
  unknown, never disabled. Only `started` and `stopped` machines are
  judged; any other state (`suspended`, `replacing`, `created`, ...) is
  unknown. A machine whose config is missing or malformed (no `config`, no
  `config.env` object, or a non-string flag value such as a Boolean) is
  unknown. A stopped machine is judged from its config only when no secret
  of that name exists; otherwise it is unknown. Wake machines first
  (`curl -s https://wanderwise-at.fly.dev/healthz`).
- `probe` (after the WW-02B.2 deploy): for each machine, a credential-free
  `GET /api/user/email-verification/request` routed to that machine with the
  `fly-force-instance-id` header. The flag gate answers it before any
  session, cookie or database work (pinned in
  `email-verification.app.test.mjs`, "F42 effective-flag probe contract"):
  `404` with `{"code":"NOT_FOUND"}` is disabled, `405` with `Allow: POST` is
  enabled, anything else (an older image's HTML, an error, no answer) is
  unknown. This is the authoritative check of the live process.

Exit 0 only when every machine is disabled. Exit 1 (enabled somewhere) and
exit 3 (unknown: a failed, malformed or incomplete lookup, or a machine that
could not be judged) both **block a release**. `fly.toml`, the `Dockerfile`
and `.dockerignore` are pinned by a test so that the flag cannot come from
the image or from a shipped `.env`.

## 9. Migration 005

Run only on a database you are authorized to change. Against anything but a
disposable synthetic database, it is a separately authorized owner procedure
(section 11, item 2). Never on the Neon dev branch as part of testing.

**Preflight.** 005 requires 004. It raises
`Migration 005 stopped: migration 004 is missing ... No changes were made.`
if `"user".email_verified_at` or the `user_email_change_clears_verification`
trigger is missing. 005 checks only that the 004 trigger exists; the
runbook preflight also requires it to be **enabled** (`tgenabled` `O` or `A`;
a disabled or replica-only trigger would leave a stale `email_verified_at`
after an email change). To check by hand first:

```sql
SELECT
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = '"user"'::regclass
          AND attname = 'email_verified_at' AND NOT attisdropped) AS has_004_column,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"user"'::regclass
          AND tgname = 'user_email_change_clears_verification') AS has_004_trigger,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"user"'::regclass
          AND tgname = 'user_email_change_clears_verification'
          AND tgenabled IN ('O', 'A')) AS has_004_trigger_enabled;
```

**Apply** (one transaction, safe to re-run). On a disposable synthetic
database, with the same isolated, pinned command form as section 12 (never
`$DATABASE_URL` or an inherited connection):

```sh
env -i PATH="$PATH" HOME="$HOME" psql -X -h 127.0.0.1 -p 5432 -U <user> -d ww_synth_<name> -v ON_ERROR_STOP=1 -f migrations/005_email_verification.sql
```

Development and production use the owner-run procedure in
[migration-005-runbook.md](migration-005-runbook.md)
(`scripts/migration-005/migrate-005.sh`). It establishes the application's
effective database role and refuses unless the migration role matches it,
requires the 004 trigger to be enabled, bounds locks and statements, and
checks a data baseline before and after. Production is activation item 2 and
is separately authorized.

**Post-migration verification:**

```sql
-- Both tables and the trigger exist.
SELECT to_regclass('email_verification_tokens') IS NOT NULL AS tokens,
       to_regclass('email_verification_requests') IS NOT NULL AS requests,
       EXISTS (SELECT 1 FROM pg_trigger
               WHERE tgname = 'user_email_change_clears_verification_tokens') AS trigger;

-- Constraints (primary keys, CHECKs, cascading foreign keys).
SELECT conrelid::regclass, conname, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid IN ('email_verification_tokens'::regclass, 'email_verification_requests'::regclass)
ORDER BY 1, 2;

-- Indexes: token_hash (unique), expires_at, (user_id, requested_at), requested_at.
SELECT indexname, indexdef FROM pg_indexes
WHERE tablename IN ('email_verification_tokens', 'email_verification_requests');

-- PUBLIC (grantee 0) has no privileges: expect 0.
SELECT count(*) FROM pg_class c,
  aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
WHERE c.relname IN ('email_verification_tokens', 'email_verification_requests')
  AND a.grantee = 0;

-- 004 is unchanged: the trigger and both CHECK rules are still there.
SELECT tgname FROM pg_trigger WHERE tgname = 'user_email_change_clears_verification';
SELECT conname FROM pg_constraint WHERE conrelid = '"user"'::regclass AND contype = 'c';
```

**Rollback** (never applied automatically; turn the flag off first):

```sh
env -i PATH="$PATH" HOME="$HOME" psql -X -h 127.0.0.1 -p 5432 -U <user> -d ww_synth_<name> -v ON_ERROR_STOP=1 -f migrations/005_email_verification.rollback.sql
```

It drops only the 005 trigger, its function and the two tables (outstanding
tokens and request history, nothing else). `"user"`, `email_verified_at`, the
004 trigger, CHECK rules and index, and every other table are untouched. It
uses no `CASCADE`, so an unexpected dependency stops it.

**Recovery.** If 005 fails part way, the transaction rolls back and nothing
changes; fix the reported prerequisite and re-run. If 005 was applied and
must be removed: set `EMAIL_VERIFICATION_ENABLED` off (or leave it off),
run the rollback, then run the verification queries and expect `tokens`,
`requests` and `trigger` to be false. Users lose only outstanding links and
the request history; `email_verified_at` values are kept. Re-applying 005
later starts with empty tables. These steps are exercised only on
disposable synthetic databases (CMD-PG).

**The feature flag does not control the 005 trigger.** With
`EMAIL_VERIFICATION_ENABLED` off, no application code reads or writes the
005 tables, but once 005 is applied the trigger fires on every `UPDATE` that
changes `"user".email`, whatever the flag says: profile email changes,
an older application image after a WP-01D rollback, and manual SQL. It runs
`DELETE FROM email_verification_tokens` with the updating role's
privileges, so that role must own or be granted the table (the application
role owns it when it applies 005), and turning the flag off does not stop
it. If the trigger itself is the problem, the remedy is the rollback.

`database.sql` carries the matching reference definitions (a unit test
compares them, function bodies and trigger included, with 005).

## 10. WW-02B.3 frontend requirements

The `/verify-email` page is not part of WW-02B.2; until it exists the SPA
catch-all serves `index.html` and the token never reaches the server. The
page must:

- read the token from the URL fragment (`#token=`), never from the query;
- remove it from the address bar and history with `history.replaceState`
  before doing anything else;
- keep it out of analytics, logging and error reporting (no page-view URL,
  breadcrumb or error payload may contain the fragment);
- send `Referrer-Policy: no-referrer` for the page;
- `POST /api/user/email-verification/confirm` with
  `{ "token": "..." }` and `Content-Type: application/json`, by relative URL
  so the request stays same-origin (D2.3): through the Vite dev proxy in
  development, and to the serving origin in production;
- show one generic message for 400 (the link is invalid or has expired) and
  offer to request a new email.

## 11. Activation sequence and checklist

Each item is an owner action. None was performed in WW-02B.2.

1. [ ] Deploy the backend with `EMAIL_VERIFICATION_ENABLED` unset or `false`.
       Since WP-01A, merging to `master` is the deployment: CI verifies the
       commit, deploys it, then runs the post-deploy smoke check (health v2
       fresh `/readyz` verification, docs/health-contract.md and
       docs/ci-deployment.md). Before merging,
       `email-verification-flag-state.sh runtime` must print
       `RESULT: DISABLED on every machine.` (section 8, "Effective flag
       check"); unknown blocks the merge. After the deploy, the smoke check
       must pass and both `runtime` and `probe` must report DISABLED; if
       either reports enabled or unknown, stop and roll back (WP-01D).
2. [ ] Apply and verify migration 005 in production through
       migration-005-runbook.md: independent backup and restore drill,
       rehearsal, restore point and the production run, each separately
       authorized (runbook section 4).
3. [ ] Deploy the WW-02B.3 frontend.
4. [ ] Configure production email credentials (transactional-email.md) and
       `APP_ORIGIN` (`https://...`).
5. [ ] Verify the effective client-IP trust boundary in production: Fly
       appends the client address as the rightmost `X-Forwarded-For` entry,
       and the app is reachable only through Fly's proxy (section 7).
6. [ ] Complete owner manual acceptance AC-20 (section 13) and record the
       results there. Mandatory: the flag must not be enabled until every
       AC-20 step has passed (D1, section 14).
7. [ ] Explicitly authorize setting `EMAIL_VERIFICATION_ENABLED=true`.

## 12. Tests

| Command       | File                                               | What                                                                                    |
| ------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| CMD-EMAIL-SVC | `server/__tests__/email-service.test.mjs`          | Prerequisites 1 and 2, layout action, narrowed isolation test                           |
| CMD-EV-UNIT   | `server/__tests__/email-verification.test.mjs`     | Mocked database: tokens, issuance, redemption, limits, flag, logging, sweep, guards     |
| CMD-APP       | `server/__tests__/email-verification.app.test.mjs` | Real `createApp`: order, parser errors, gate ahead of session, IP keys, session effects |
| CMD-PG        | `server/__tests__/email-verification.pg.test.mjs`  | Real PostgreSQL: migration, trigger, cascade, limits, races, atomicity, sweep           |
| CMD-MIG-TOOLS | `server/__tests__/migration-005-tools.test.mjs`    | Migration 005 driver refusals, psql failure propagation, pinned hashes, role reporter   |
| CMD-PG-MIG    | `server/__tests__/migration-005-reconcile.pg.test.mjs` | Real PostgreSQL: reconcile refused while a migration session can still commit     |
| CMD-PG-ROLES  | `server/__tests__/migration-005-preflight-roles.pg.test.mjs` | Real PostgreSQL (F44): preflight check 10 and the post-check against real roles |

The mocked tests install throwing `pool.query` / `pool.connect` spies before
loading any router, inject the session store, passport, `sendEmail` and the
transport, and never load dotenv, `server.js` or `session-middleware.js`. No
test contacts Resend or sends email.

### Synthetic PostgreSQL setup (CMD-PG)

The PostgreSQL tests run only on a local, disposable database that the owner
designates. Placeholders only; never commit a real URL, user or name.

**Every administrative command below runs under `env -i`** with only `PATH`
and `HOME`, and names the server, port, user and database explicitly
(`-h 127.0.0.1 -p 5432 -U <user>`), so no inherited `PGHOST`, `PGHOSTADDR`,
`PGPORT`, `PGDATABASE`, `PGUSER`, `PGSERVICE`, `PGSERVICEFILE`,
`PGOPTIONS`, `PGSSLMODE`, `DATABASE_URL` or other variable can send it to
another server. `-X` skips `~/.psqlrc`; `ON_ERROR_STOP=1` stops at the first
error. `env -i` also clears `PGPASSWORD`: give the password at the prompt or
through `~/.pgpass`. Do not shorten these commands; a unit test checks them.

1. Create the database. `createdb` fails if the name already exists, so an
   existing database is never reused or marked.

   ```sh
   env -i PATH="$PATH" HOME="$HOME" createdb -h 127.0.0.1 -p 5432 -U <user> --maintenance-db=postgres ww_synth_<name>
   ```

2. Mark it. In the same session, the block refuses unless the connected
   database is a `ww_synth_` name on a loopback address (or a Unix socket),
   and only then writes the marker, for the database it is connected to:

   ```sh
   env -i PATH="$PATH" HOME="$HOME" psql -X -h 127.0.0.1 -p 5432 -U <user> -d ww_synth_<name> -v ON_ERROR_STOP=1 <<'SQL'
   DO $$
   BEGIN
     IF current_database() !~ '^ww_synth_[a-z0-9_]+$'
        OR NOT (inet_server_addr() IS NULL
                OR host(inet_server_addr()) IN ('127.0.0.1', '::1')) THEN
       RAISE EXCEPTION 'refusing to mark %: not a loopback ww_synth_ database', current_database();
     END IF;
     EXECUTE format('COMMENT ON DATABASE %I IS %L', current_database(), 'wanderwise-synthetic-disposable');
   END
   $$;
   SQL
   ```

3. Run CMD-PG with only the variables it needs:

   ```sh
   env -i PATH="$PATH" HOME="$HOME" \
     WW_PG_TEST_DATABASE_URL='postgresql://<user>@127.0.0.1:5432/ww_synth_<name>' \
     WW_PG_TESTS=required npx vitest run server/__tests__/email-verification.pg.test.mjs
   ```

CMD-PG-MIG runs the same way, with the same two variables, on
`server/__tests__/migration-005-reconcile.pg.test.mjs`. It needs `psql` on
`PATH` and a passwordless loopback role, never runs migration 005, and works
only in its own `ww_t_<hex>` schema.

CMD-PG-ROLES runs the same way, with the same two variables, on
`server/__tests__/migration-005-preflight-roles.pg.test.mjs`. It needs `psql`
on `PATH` and a passwordless loopback **superuser** role, because it creates
test roles. Roles are cluster-wide, so each one is named
`ww_t_<hex>_<suffix>` after the run's schema, and the file drops every role
it created. It applies and rolls back 005 only inside its own `ww_t_<hex>`
schema.

Tests that run scripts calling `flyctl`, `gh` or `psql` use an executable
allowlist (`server/__tests__/helpers/hermetic-exec.mjs`): the script's
`PATH` is the test's fakes plus symlinks to exactly the tools it needs, and
the file fails before any test if a fake is not executable or a real service
CLI is reachable. Only CMD-PG-MIG and CMD-PG-ROLES may run the real `psql`,
against the synthetic database.

The PG tests build their own schema in a random `ww_t_<hex>` schema; they do
not need `database.sql` to be loaded first. One scenario
(`reference-schema-init`) loads `database.sql` itself into a second, empty
`ww_t_<hex>` schema in one transaction, checks `map_items` and its sequence
and `testtable` (columns, `numeric(10,6)` coordinates, `GENERATED ALWAYS`
identity, primary key, and that an explicit `id` is rejected without
`OVERRIDING SYSTEM VALUE`) and every sequence's ownership against the
production metadata (WP-02B, 2026-12-15), applies 005 over it, and drops
that schema.

The guard (`server/__tests__/helpers/pg-synthetic.mjs`) reads only
`WW_PG_TEST_DATABASE_URL`, never `DATABASE_URL` or `.env`. Before connecting
it requires `postgresql://`, no query string, a host of `localhost`,
`127.0.0.1` or `[::1]`, a database matching `^ww_synth_[a-z0-9_]+$`, and none
of `PGHOST`, `PGHOSTADDR`, `PGDATABASE`, `PGSERVICE`, `PGSERVICEFILE` or
`PGOPTIONS` set. It connects with discrete fields and `ssl: false`, then,
before any change, checks `current_database()`, a loopback (or Unix socket)
`inet_server_addr()` and the marker comment. It works only in a new schema
`ww_t_<random hex>` and drops only that schema. With `WW_PG_TESTS=required`
a missing or rejected URL fails the run at load time; without it the suite
is skipped (the full suite, CMD-FULL, does not repeat it). The file ends by
asserting that every planned scenario ran.

## 13. Owner manual acceptance (AC-20)

**Status: pending.** Run by the owner only, never by automation, against a
disposable database and the owner's own inbox.

1. Create a local `ww_synth_<name>` database and mark it (section 12, steps
   1 and 2). Then build the schema from `database.sql` and apply 005 (a
   no-op that confirms the 005 objects; 001 to 004 are already reflected in
   `database.sql`). The session first refuses unless the connected database
   is a loopback `ww_synth_` database carrying the marker, and loads
   `database.sql` in one transaction, so a failure leaves nothing behind:

   ```sh
   env -i PATH="$PATH" HOME="$HOME" psql -X -h 127.0.0.1 -p 5432 -U <user> -d ww_synth_<name> -v ON_ERROR_STOP=1 <<'SQL'
   DO $$
   BEGIN
     IF current_database() !~ '^ww_synth_[a-z0-9_]+$'
        OR NOT (inet_server_addr() IS NULL
                OR host(inet_server_addr()) IN ('127.0.0.1', '::1'))
        OR shobj_description((SELECT oid FROM pg_database WHERE datname = current_database()),
                             'pg_database') IS DISTINCT FROM 'wanderwise-synthetic-disposable' THEN
       RAISE EXCEPTION 'refusing: % is not a marked loopback ww_synth_ database', current_database();
     END IF;
   END
   $$;
   BEGIN;
   \i database.sql
   COMMIT;
   \i migrations/005_email_verification.sql
   SQL
   ```

   Run it from the repository root. `database.sql` declares every sequence
   before its first use and creates every table before any reference to it,
   including `map_items` (from the owner's read-only production catalog
   metadata, 2026-12-11) before `itinerary_map_items`. `testtable` (used by
   the upload and map update routes) comes from the same source; its
   identity sequence uses standard PostgreSQL integer defaults because
   production's sequence settings were not retrieved. Executing it on
   PostgreSQL is checked by the CMD-PG scenario `reference-schema-init`.

2. Create an empty directory outside the repository, with no `.env`, and run
   every step from it under `env -i` with only: `PATH`, `HOME`,
   `NODE_ENV=development`,
   `DATABASE_URL=postgresql://<user>@127.0.0.1:5432/ww_synth_<name>?sslmode=disable`,
   `SERVER_SESSION_SECRET`, `EMAIL_DELIVERY=resend`, `RESEND_API_KEY`, a
   verified-domain `EMAIL_FROM`, `EMAIL_DEV_ALLOWED_RECIPIENTS` containing
   only the owner inbox, `APP_ORIGIN=http://localhost:5173` and
   `EMAIL_VERIFICATION_ENABLED=true`.
3. Run `node <repo>/scripts/verify-synthetic-db.js`. It refuses if
   `<cwd>/.env` exists, if any `PG*` variable is set, or if `DATABASE_URL` is
   not a loopback `ww_synth_` URL whose only query is `sslmode=disable`. It
   then connects through `server/modules/pool.js` (the application's own
   connection path) and runs SELECT statements only: identity, loopback
   server address, marker, 004/005 objects and `pg_stat_ssl`. If it fails,
   stop and report the prerequisite.
   `pool.js` forces an `ssl` option; with the installed pg 8.23.0 and
   pg-connection-string 2.14.0, `sslmode=disable` in the URL overrides it
   (`ssl: false`), confirmed offline and by a unit test. If the connection
   still fails, the prerequisite is a local PostgreSQL with SSL enabled;
   `pool.js` is not changed.
4. Only then start `node <repo>/server/server.js`. Module and build paths
   resolve from the script's location; only `.env` lookup uses the working
   directory, which has none.
5. Register and sign in a synthetic test account whose email is the
   allowlisted owner inbox.
6. Send exactly one `POST /api/user/email-verification/request` (with
   `X-Expected-User-Id`).
7. Confirm the email arrived and renders correctly (subject, link, 30-minute
   expiry, ignore instruction).
8. `GET /api/user/email-verification/confirm` returns 405, and
   `email_verified_at` is still `NULL` in psql.
9. `POST /api/user/email-verification/confirm` with the token returns 200,
   and `email_verified_at` is set.
10. A second identical POST returns 400 `INVALID_TOKEN`.
11. Stop the server.

| Step                                  | Result  | Date | By  |
| ------------------------------------- | ------- | ---- | --- |
| Preflight passed before server start  | pending |      |     |
| One live email requested and received | pending |      |     |
| Rendering checked                     | pending |      |     |
| GET /confirm 405, no state change     | pending |      |     |
| POST /confirm 200, verified           | pending |      |     |
| Second POST 400 INVALID_TOKEN         | pending |      |     |

## 14. Specification amendments (WW-02B.2): approved

**Status: approved by the owner on 2026-12-16, as revised, with the D2
same-origin clarification below.** The independent WW-02B.2
review accepted the implementation for PR preparation with
`EMAIL_VERIFICATION_ENABLED` disabled and asked for these amendments to be
prepared for approval. They change the specification so it matches the
implementation as reviewed. D1, D2.1 to D2.3, D3 and D5 change no code. D2.4
describes the health v2 integration (route order and the shutdown stop
wiring), and D4 the `database.sql` baseline correction from WP-02B; both are
in WW-02B.2 commits, and neither changes any database. The original task
definition and earlier reports are unchanged.

**D1. AC-20 is mandatory before activation.** AC-20 (section 13) no longer
gates merging or deploying WW-02B.2 with the flag off. It gates activation:
`EMAIL_VERIFICATION_ENABLED` must not be set to `true` in any shared
environment until every AC-20 step has passed and is recorded in section 13
(activation item 6). The non-delivery steps were rehearsed on a synthetic
database (flag on, `EMAIL_DELIVERY=log`); live delivery and rendering remain
owner-only.

**D2. REQ-19 middleware order, four amendments.** The order in section 1
replaces REQ-19's list:

1. _Pre-session rejections with the flag on._ `disabledGate` also answers,
   before the session middleware: `405` for any method but POST on either
   path, and on `/confirm` the IP limit (`429`) and token validation
   (`400 INVALID_TOKEN`), reading only `req.body.token` as already parsed.
   It never reads the session, cookies or the database. REQ-19's "otherwise
   calls next()" is replaced. Only a POST `/request`, or a POST `/confirm`
   with a canonical token, reaches the session store.
2. _Scoped error handler._ A path-scoped `errorHandler` follows the
   verification router (layer 10b) and turns session, passport or other
   upstream failures on the two paths into the JSON `500` with both security
   headers and a redacted log line.
3. _CORS and OPTIONS._ The CORS layer does not end `OPTIONS` on the two
   verification paths with its own `204`; those requests get `404` (flag
   off) or `405` (flag on) with both security headers. Origin and
   credentials are unchanged on every path.

   _Same-origin assumption (clarification, 2026-12-16)._ This relies on
   browsers calling the two verification endpoints same-origin, so they
   never send a CORS preflight there. That holds for the supported request
   flows: in production the Express server serves the built frontend and the
   API from one origin; in development the page comes from the Vite dev
   server (`http://localhost:5173`) and `vite.config.mjs` proxies `/api` to
   `http://localhost:8080` server-side, so the browser still sees one origin.
   The frontend must therefore call these endpoints by relative URL
   (`/api/user/email-verification/...`), never through an absolute API base
   URL or another host or port. A page on any other origin (for example
   `http://localhost:5173` calling `http://localhost:8080` directly) makes
   the browser preflight the JSON `POST`; the preflight gets `404` or `405`
   without CORS headers, and the browser blocks the request. That is
   intended: the verification endpoints are not a cross-origin API, and
   allowing cross-origin use would be a separate, reviewed change.

   Verified 2026-12-16 in headless Chrome through the real Vite dev proxy
   and the real `createApp` (synthetic in-memory database, fake mailer): a
   signed-in `POST /request` with `Content-Type: application/json` and
   `X-Expected-User-Id`, then `POST /confirm` with the emailed token, sent no
   `OPTIONS`; with the flag off both got the backend's `404`, with it on
   `202` then `200` (`verified`). The same held with the page served by the
   backend itself (the production shape). The cross-origin control was
   preflighted, answered `404` (flag off) or `405` (flag on), and blocked by
   the browser.

4. _WP-01 and health v2 layers first._ The WP-01C shutdown gate is the
   first middleware. The health contract v2 routes (WP-02H.3B) follow it, in
   this order: `GET /healthz`, `GET /livez`, `GET /readyz`, all before
   `cors`, the session and passport, from the single
   `mountHealthRoute(app, { pool })` call. `createApp` takes the one shared
   `pool` for them. Mounting starts health v2's startup database
   verification (accepted WP-02H.3B behavior); the shutdown gate still
   answers every request that arrives after shutdown begins, health routes
   included, with `503` and no session, store or database work of its own.
   `server/server.js` keeps `listen` and `registerShutdownHandlers`, and
   passes `stopHealthChecks: getHealthChecks(app).stop`, so shutdown stops
   startup verification retries before draining and closing the pool,
   within the unchanged WP-01C deadlines.

**D3. A-25: eleven parser error types.** `bodyErrorHandler` recognizes the
eight A-25 types plus the three the installed body-parser and raw-body
versions also emit: `querystring.parse.rangeError` (the extended urlencoded
parser's depth limit), `stream.not.readable` and `entity.verify.failed`. A
test checks the list against the installed sources. Every other error is
passed on unchanged.

**D4. Reference-schema sequence ownership and coordinate types: resolved by
WP-02B.** The WP-02B read-only production preflight (2026-12-15) found
`users_user_id_seq`, `packinglist_item_id_seq` and `map_items_id_seq` each
`OWNED BY` the column whose default uses it, and `map_items` and `testtable`
coordinates typed `numeric(10,6)`. `database.sql` now records the same:
`ALTER SEQUENCE ... OWNED BY` for the three sequences, after each table is
created, and `numeric(10,6)` latitude and longitude on both tables. The
static reference-schema tests and the CMD-PG scenario `reference-schema-init`
check both, including the full sequence-ownership classification. These are
repository baseline corrections only: production already has this state, and
nothing is applied to any database. Sequence current values and role names
stay out of the reference schema.

**D5. Unauthenticated response and APP_ORIGIN hosts.** An unauthenticated
`POST /request` returns `401` with
`{"code":"UNAUTHENTICATED","message":"Sign in to continue"}`.
`APP_ORIGIN` hosts must be ASCII (internationalized names in punycode);
non-ASCII hosts are rejected, while case, a default `:443` and a trailing `/`
are normalized.

| Amendment | Decision                                          | Date       | By    |
| --------- | ------------------------------------------------- | ---------- | ----- |
| D1        | approved                                          | 2026-12-16 | Owner |
| D2        | approved, with the D2.3 same-origin clarification | 2026-12-16 | Owner |
| D3        | approved                                          | 2026-12-16 | Owner |
| D4        | approved                                          | 2026-12-16 | Owner |
| D5        | approved                                          | 2026-12-16 | Owner |
