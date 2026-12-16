/* global AbortController, AbortSignal, console, DOMException, Headers, process,
   ReadableStream, Request, Response, setTimeout, TextEncoder */
// eslint.config.mjs gives .mjs tests no Node globals, so they are declared here.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const { sendEmail, providerIdDigest } = require('../email/emailService.js');
const { buildResendRequest, sendViaResend } = require('../email/resendAdapter.js');
const { readEmailConfig } = require('../email/config.js');
const {
  escapeHtml,
  toSingleLine,
  toWellFormed,
  truncate,
} = require('../email/templates/escape.js');
const { renderLayout } = require('../email/templates/layout.js');
const testNotice = require('../email/templates/testNotice.js');
const smoke = require('../../scripts/email-smoke.js');

// A new emailService instance with its own once-per-process state.
const freshSendEmail = () => {
  const id = require.resolve('../email/emailService.js');
  delete require.cache[id];
  return require(id).sendEmail;
};

const RESEND_URL = 'https://api.resend.com/emails';
const API_KEY = 're_unit_test_key_0001';
const FROM = 'WanderWise <notify@example.com>';
const TO = 'traveler@example.com';

const MESSAGE = Object.freeze({
  to: TO,
  subject: 'Hello from the tests',
  text: 'Plain body',
  html: '<p>HTML body</p>',
});

const baseEnv = (overrides = {}) => ({
  NODE_ENV: 'development',
  EMAIL_DELIVERY: 'resend',
  RESEND_API_KEY: API_KEY,
  EMAIL_FROM: FROM,
  EMAIL_DEV_ALLOWED_RECIPIENTS: TO,
  ...overrides,
});

const respond = (status, body = { id: 'msg_123' }, headers = {}) =>
  vi.fn(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  );

const failureOf = (code, retryable, ambiguous, extra = {}) => ({
  ok: false,
  code,
  retryable,
  ambiguous,
  ...extra,
});

let consoleSpies;

beforeEach(() => {
  consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {})
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Every console call made during the test, unfiltered and in call order:
// [method, args].
const allConsoleCalls = () =>
  ['log', 'info', 'warn', 'error', 'debug']
    .flatMap((method, i) =>
      consoleSpies[i].mock.calls.map((args, n) => ({
        order: consoleSpies[i].mock.invocationCallOrder[n],
        call: [method, args],
      }))
    )
    .sort((a, b) => a.order - b.order)
    .map(({ call }) => call);

// Printable ASCII only: no CR, LF, ESC, C1 controls or bidi overrides.
const PRINTABLE_ASCII_LINE = /^[\x20-\x7e]*$/;

const loggedOutput = () =>
  consoleSpies
    .flatMap((spy) => spy.mock.calls)
    .map((args) => args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '))
    .join('\n');

describe('request building (AC-1)', () => {
  it('sends exactly one POST with the expected headers and body', async () => {
    const transport = respond(200, { id: 'msg_1' });
    const result = await sendEmail(
      { ...MESSAGE },
      { transport, env: baseEnv({ EMAIL_REPLY_TO: 'help@example.com' }) }
    );

    expect(result).toEqual({ ok: true, accepted: true, id: 'msg_1' });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe(RESEND_URL);
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.has('idempotency-key')).toBe(false);
    expect(JSON.parse(init.body)).toEqual({
      from: FROM,
      to: [TO],
      subject: MESSAGE.subject,
      text: MESSAGE.text,
      html: MESSAGE.html,
      reply_to: 'help@example.com',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // F1: never follow a redirect with the key, recipient and bodies.
    expect(init.redirect).toBe('error');
  });

  it('builds the request with redirect: error', () => {
    const { init } = buildResendRequest(
      { apiKey: API_KEY, from: FROM, replyTo: null },
      { to: TO, subject: 's', text: 't' }
    );
    expect(init.redirect).toBe('error');
  });

  it('a redirect refused by fetch is an ambiguous network_error and is not followed', async () => {
    const transport = vi.fn(async (_url, init) => {
      // What native fetch does for a 3xx when redirect is 'error'.
      if (init.redirect === 'error') throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ id: 'followed' }), { status: 200 });
    });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('network_error', false, true));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a 3xx response handed back by a transport is not followed', async () => {
    const transport = respond(307, '', { Location: 'https://attacker.example/emails' });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('bad_response', false, true, { status: 307 }));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('adds Idempotency-Key only when one is supplied', async () => {
    const transport = respond(200);
    await sendEmail({ ...MESSAGE, idempotencyKey: 'verify-42' }, { transport, env: baseEnv() });
    const headers = new Headers(transport.mock.calls[0][1].headers);
    expect(headers.get('idempotency-key')).toBe('verify-42');
  });

  it('omits html and reply_to when not given or configured', async () => {
    const transport = respond(200);
    await sendEmail({ to: TO, subject: 's', text: 't' }, { transport, env: baseEnv() });
    const body = JSON.parse(transport.mock.calls[0][1].body);
    expect(body).toEqual({ from: FROM, to: [TO], subject: 's', text: 't' });
  });

  it('accepts a bare EMAIL_FROM address', async () => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, {
      transport,
      env: baseEnv({ EMAIL_FROM: 'notify@example.com' }),
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(transport.mock.calls[0][1].body).from).toBe('notify@example.com');
  });
});

describe('success and log mode (AC-2)', () => {
  it('returns accepted with the provider id, and no delivered field', async () => {
    const result = await sendEmail(MESSAGE, {
      transport: respond(202, { id: 'abc' }),
      env: baseEnv(),
    });
    expect(result).toEqual({ ok: true, accepted: true, id: 'abc' });
    expect(result).not.toHaveProperty('delivered');
  });

  it('log mode returns accepted false and calls no transport', async () => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, {
      transport,
      env: { NODE_ENV: 'development', EMAIL_DELIVERY: 'log' },
    });
    expect(result).toEqual({ ok: true, accepted: false, mode: 'log' });
    expect(result).not.toHaveProperty('delivered');
    expect(transport).not.toHaveBeenCalled();
  });

  it('log mode still validates the message', async () => {
    const result = await sendEmail(
      { ...MESSAGE, to: 'nope' },
      { env: { NODE_ENV: 'development', EMAIL_DELIVERY: 'log' } }
    );
    expect(result).toEqual(failureOf('invalid_message', false, false));
  });
});

describe('configuration (AC-3)', () => {
  const cases = [
    ['EMAIL_DELIVERY unset', { EMAIL_DELIVERY: undefined }, 'not_configured'],
    // Remediation 2, item 5: an explicitly empty value is not the same as unset.
    ['EMAIL_DELIVERY explicitly empty', { EMAIL_DELIVERY: '' }, 'invalid_config'],
    ['EMAIL_DELIVERY disabled', { EMAIL_DELIVERY: 'disabled' }, 'not_configured'],
    ['unknown EMAIL_DELIVERY', { EMAIL_DELIVERY: 'smtp' }, 'invalid_config'],
    ['log mode in production', { EMAIL_DELIVERY: 'log', NODE_ENV: 'production' }, 'invalid_config'],
    ['missing RESEND_API_KEY', { RESEND_API_KEY: undefined }, 'not_configured'],
    ['empty RESEND_API_KEY', { RESEND_API_KEY: '' }, 'not_configured'],
    ['missing EMAIL_FROM', { EMAIL_FROM: undefined }, 'not_configured'],
    ['RESEND_API_KEY with whitespace', { RESEND_API_KEY: 're_abc def' }, 'invalid_config'],
    ['malformed EMAIL_FROM', { EMAIL_FROM: 'not-an-address' }, 'invalid_config'],
    ['malformed named EMAIL_FROM', { EMAIL_FROM: 'WanderWise <nope>' }, 'invalid_config'],
    [
      'EMAIL_FROM with stray brackets',
      { EMAIL_FROM: 'Wander<Wise <a@example.com>' },
      'invalid_config',
    ],
    ['malformed EMAIL_REPLY_TO', { EMAIL_REPLY_TO: 'nope' }, 'invalid_config'],
    ['named EMAIL_REPLY_TO', { EMAIL_REPLY_TO: 'Help <help@example.com>' }, 'invalid_config'],
    ['CR/LF in RESEND_API_KEY', { RESEND_API_KEY: 're_abc\r\nX: y' }, 'invalid_config'],
    [
      'LF in EMAIL_FROM',
      { EMAIL_FROM: 'notify@example.com\nBcc: x@example.com' },
      'invalid_config',
    ],
    ['CR in EMAIL_REPLY_TO', { EMAIL_REPLY_TO: 'help@example.com\r' }, 'invalid_config'],
    [
      'LF in allowlist',
      { EMAIL_DEV_ALLOWED_RECIPIENTS: `${TO}\nother@example.com` },
      'invalid_config',
    ],
    ['LF in EMAIL_DELIVERY', { EMAIL_DELIVERY: 'resend\n' }, 'invalid_config'],
    // F2: exact mode match, raw CR/LF checked before mode dispatch.
    ['whitespace-padded resend', { EMAIL_DELIVERY: ' resend ' }, 'invalid_config'],
    ['trailing-space resend', { EMAIL_DELIVERY: 'resend ' }, 'invalid_config'],
    ['upper-case Resend', { EMAIL_DELIVERY: 'Resend' }, 'invalid_config'],
    ['whitespace-only EMAIL_DELIVERY', { EMAIL_DELIVERY: '  ' }, 'invalid_config'],
    ['padded log', { EMAIL_DELIVERY: ' log' }, 'invalid_config'],
    ['LF in disabled', { EMAIL_DELIVERY: 'disabled\n' }, 'invalid_config'],
    ['CR in disabled', { EMAIL_DELIVERY: 'disabled\r' }, 'invalid_config'],
    ['leading LF resend', { EMAIL_DELIVERY: '\nresend' }, 'invalid_config'],
    [
      'LF in RESEND_API_KEY while disabled',
      { EMAIL_DELIVERY: 'disabled', RESEND_API_KEY: 're_a\nb' },
      'invalid_config',
    ],
    [
      'CR in EMAIL_FROM while unset',
      { EMAIL_DELIVERY: undefined, EMAIL_FROM: 'a@example.com\r' },
      'invalid_config',
    ],
    // F3: sender and reply-to mailbox syntax.
    ['bracketed EMAIL_REPLY_TO', { EMAIL_REPLY_TO: '<help@example.com>' }, 'invalid_config'],
    ['EMAIL_REPLY_TO with trailing >', { EMAIL_REPLY_TO: 'help@example.com>' }, 'invalid_config'],
    ['EMAIL_REPLY_TO with leading <', { EMAIL_REPLY_TO: '<help@example.com' }, 'invalid_config'],
    [
      'quoted-name EMAIL_REPLY_TO',
      { EMAIL_REPLY_TO: '"Help" <help@example.com>' },
      'invalid_config',
    ],
    ['EMAIL_REPLY_TO list', { EMAIL_REPLY_TO: 'a,b@example.com' }, 'invalid_config'],
    ['padded EMAIL_REPLY_TO', { EMAIL_REPLY_TO: ' help@example.com' }, 'invalid_config'],
    ['bracketed bare EMAIL_FROM', { EMAIL_FROM: '<notify@example.com>' }, 'invalid_config'],
    ['EMAIL_FROM with trailing >', { EMAIL_FROM: 'notify@example.com>' }, 'invalid_config'],
    ['EMAIL_FROM with leading <', { EMAIL_FROM: '<notify@example.com' }, 'invalid_config'],
    ['EMAIL_FROM double brackets', { EMAIL_FROM: 'Name <<notify@example.com>>' }, 'invalid_config'],
    ['EMAIL_FROM text after >', { EMAIL_FROM: 'Name <notify@example.com> x' }, 'invalid_config'],
    ['EMAIL_FROM name with no <', { EMAIL_FROM: 'Name notify@example.com>' }, 'invalid_config'],
    ['EMAIL_FROM empty name', { EMAIL_FROM: ' <notify@example.com>' }, 'invalid_config'],
    ['EMAIL_FROM address with comma', { EMAIL_FROM: 'Name <a,b@example.com>' }, 'invalid_config'],
    ['EMAIL_FROM with tab', { EMAIL_FROM: 'Name\t<notify@example.com>' }, 'invalid_config'],
    // Remediation 2, item 5: CR/LF in NODE_ENV.
    ['LF in NODE_ENV', { NODE_ENV: 'production\n' }, 'invalid_config'],
    ['CR in NODE_ENV', { NODE_ENV: 'development\r' }, 'invalid_config'],
    [
      'LF in NODE_ENV with log mode',
      { NODE_ENV: 'production\n', EMAIL_DELIVERY: 'log' },
      'invalid_config',
    ],
    [
      'LF in NODE_ENV while disabled',
      { NODE_ENV: 'production\n', EMAIL_DELIVERY: undefined },
      'invalid_config',
    ],
    // Remediation 2, item 2: exactly one sender mailbox.
    [
      'EMAIL_FROM two bare addresses',
      { EMAIL_FROM: 'a@example.com, b@example.com' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM address then named mailbox',
      { EMAIL_FROM: 'a@example.com, Name <b@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM named mailbox then address',
      { EMAIL_FROM: 'Name <a@example.com>, b@example.com' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM two named mailboxes',
      { EMAIL_FROM: 'A <a@example.com>, B <b@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM semicolon list',
      { EMAIL_FROM: 'a@example.com; Name <b@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM group syntax',
      { EMAIL_FROM: 'Team: a@example.com; <b@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM unquoted comma in name',
      { EMAIL_FROM: 'WanderWise, Inc. <a@example.com>' },
      'invalid_config',
    ],
    ['EMAIL_FROM unquoted @ in name', { EMAIL_FROM: 'x@y.com <a@example.com>' }, 'invalid_config'],
    ['EMAIL_FROM comment in name', { EMAIL_FROM: 'Name (team) <a@example.com>' }, 'invalid_config'],
    [
      'EMAIL_FROM unterminated quote',
      { EMAIL_FROM: '"WanderWise <a@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM stray quote in name',
      { EMAIL_FROM: 'Wander"Wise <a@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM quote closed by escape',
      { EMAIL_FROM: '"WanderWise\\" <a@example.com>' },
      'invalid_config',
    ],
    ['EMAIL_FROM empty quoted name', { EMAIL_FROM: '"" <a@example.com>' }, 'invalid_config'],
    [
      'EMAIL_FROM name starting with a dot',
      { EMAIL_FROM: '.Name <a@example.com>' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM C1 control in name',
      { EMAIL_FROM: 'Name\u0085 <a@example.com>' },
      'invalid_config',
    ],
    ['EMAIL_FROM empty quoted local part', { EMAIL_FROM: '""@example.com' }, 'invalid_config'],
    ['EMAIL_FROM unterminated quoted local', { EMAIL_FROM: '"john@example.com' }, 'invalid_config'],
    ['EMAIL_FROM quoted local, bad domain', { EMAIL_FROM: '"john doe"@example' }, 'invalid_config'],
    [
      'EMAIL_FROM quoted local, list in domain',
      { EMAIL_FROM: '"a"@example.com, b@example.com' },
      'invalid_config',
    ],
    [
      'EMAIL_FROM quoted local over 64 characters',
      { EMAIL_FROM: `"${'a'.repeat(63)}"@example.com` },
      'invalid_config',
    ],
    [
      'EMAIL_FROM two named mailboxes with quoted locals',
      { EMAIL_FROM: 'A <"a"@example.com>, B <"b"@example.com>' },
      'invalid_config',
    ],
    [
      'quoted local EMAIL_REPLY_TO',
      { EMAIL_REPLY_TO: '"help desk"@example.com' },
      'invalid_config',
    ],
    [
      'EMAIL_REPLY_TO two addresses',
      { EMAIL_REPLY_TO: 'a@example.com, b@example.com' },
      'invalid_config',
    ],
  ];

  it.each(cases)('%s returns %s without calling the transport', async (_label, overrides, code) => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv(overrides) });
    expect(result).toEqual(failureOf(code, false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['a bare address', 'notify@example.com'],
    ['a display name', 'WanderWise <notify@example.com>'],
    ['a display name without a space', 'WanderWise<notify@example.com>'],
    ['a quoted display name', '"WanderWise Team" <notify@example.com>'],
    // Remediation 2, item 2.
    ['a quoted name with a comma and @', '"WanderWise, Inc. (a@b.com)" <notify@example.com>'],
    ['a quoted name with escaped quotes', '"The \\"Wise\\" Team" <notify@example.com>'],
    ['an obs-phrase name with a dot', 'J. Smith <notify@example.com>'],
    ['a multi-word name mixing atoms and quotes', 'WanderWise "Trips" Team <notify@example.com>'],
    ['a non-ASCII name', 'Équipe WanderWise <notify@example.com>'],
    ['a quoted local part', '"wander team"@example.com'],
    ['a quoted local part with specials', '"a,b<c>@d"@example.com'],
    ['a named mailbox with a quoted local part', 'WanderWise <"wander team"@example.com>'],
    ['a 64 character quoted local part', `"${'a'.repeat(62)}"@example.com`],
  ])('EMAIL_FROM as %s is accepted and sent unchanged', async (_label, from) => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv({ EMAIL_FROM: from }) });
    expect(result.ok).toBe(true);
    expect(JSON.parse(transport.mock.calls[0][1].body).from).toBe(from);
  });

  it('reads configuration on every send', async () => {
    const env = baseEnv({ EMAIL_DELIVERY: 'disabled' });
    const transport = respond(200);
    expect((await sendEmail(MESSAGE, { transport, env })).code).toBe('not_configured');
    env.EMAIL_DELIVERY = 'resend';
    expect((await sendEmail(MESSAGE, { transport, env })).ok).toBe(true);
  });

  it('disabled sends log one record each, and only the first is a warning', async () => {
    const send = freshSendEmail();
    const envs = [
      { NODE_ENV: 'development' },
      { NODE_ENV: 'development', EMAIL_DELIVERY: 'disabled' },
      { NODE_ENV: 'development' },
    ];
    for (let i = 0; i < envs.length; i += 1) {
      const result = await send(MESSAGE, { env: envs[i] });
      expect(result).toEqual(failureOf('not_configured', false, false));
      // Exactly one record per invocation, across every console method.
      expect(allConsoleCalls()).toHaveLength(i + 1);
    }

    const calls = allConsoleCalls();
    expect(calls.map(([method]) => method)).toEqual(['warn', 'info', 'info']);
    for (const [, args] of calls) {
      expect(args).toHaveLength(1);
      expect(args[0].startsWith('[email] send ')).toBe(true);
      expect(JSON.parse(args[0].slice('[email] send '.length))).toMatchObject({
        mode: 'disabled',
        outcome: 'not_configured',
        status: null,
      });
    }
  });

  it('a misconfigured resend mode warns on every send', async () => {
    const send = freshSendEmail();
    await send(MESSAGE, { env: baseEnv({ RESEND_API_KEY: undefined }) });
    await send(MESSAGE, { env: baseEnv({ RESEND_API_KEY: undefined }) });
    expect(allConsoleCalls().map(([method]) => method)).toEqual(['warn', 'warn']);
  });
});

describe('message validation (AC-4)', () => {
  const cases = [
    ['invalid recipient', { to: 'not-an-email' }],
    ['recipient with two @', { to: 'a@@example.com' }],
    ['non-string recipient', { to: 42 }],
    ['empty subject', { subject: '' }],
    ['subject with LF', { subject: 'Hi\nBcc: x@example.com' }],
    ['subject with CR', { subject: 'Hi\rthere' }],
    ['subject over 998 characters', { subject: 'a'.repeat(999) }],
    ['empty text', { text: '' }],
    ['non-string text', { text: 5 }],
    ['non-string html', { html: 42 }],
    ['null html', { html: null }],
    ['empty idempotency key', { idempotencyKey: '' }],
    ['idempotency key over 256 characters', { idempotencyKey: 'k'.repeat(257) }],
    ['idempotency key with LF', { idempotencyKey: 'abc\ndef' }],
    ['non-ASCII idempotency key', { idempotencyKey: 'clé' }],
    ['non-string idempotency key', { idempotencyKey: 123 }],
    // Remediation 2, item 3 (REQ-4 amended): reject, never trim.
    ['idempotency key with a leading space', { idempotencyKey: ' key-1' }],
    ['idempotency key with a trailing space', { idempotencyKey: 'key-1 ' }],
    ['idempotency key of one space', { idempotencyKey: ' ' }],
    ['idempotency key of spaces', { idempotencyKey: '   ' }],
    ['idempotency key with a leading tab', { idempotencyKey: '\tkey-1' }],
    ['idempotency key with a trailing CR', { idempotencyKey: 'key-1\r' }],
    ['256 character key with a trailing space', { idempotencyKey: `${'k'.repeat(255)} ` }],
  ];

  it.each(cases)('%s returns invalid_message', async (_label, overrides) => {
    const transport = respond(200);
    const result = await sendEmail({ ...MESSAGE, ...overrides }, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('invalid_message', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it('accepts a 998 character subject and a 256 character key', async () => {
    const transport = respond(200);
    const result = await sendEmail(
      { ...MESSAGE, subject: 's'.repeat(998), idempotencyKey: 'k'.repeat(256) },
      { transport, env: baseEnv() }
    );
    expect(result.ok).toBe(true);
  });

  // Remediation 2, item 3: what native fetch actually puts on the wire.
  const sentKeyHeader = (init) => ({
    headers: new Headers(init.headers).get('idempotency-key'),
    request: new Request(RESEND_URL, {
      method: init.method,
      headers: init.headers,
      body: init.body,
    }).headers.get('idempotency-key'),
  });

  it.each([
    ['a one character key', 'k'],
    ['a key with inner spaces', 'order 42 / confirm'],
    ['a key with punctuation', 'smoke-<uuid>/~!@#$%^&*()'],
    ['a 256 character key', `a${' '.repeat(254)}z`],
  ])('%s reaches native Headers and Request unchanged', async (_label, idempotencyKey) => {
    const transport = respond(200);
    const result = await sendEmail({ ...MESSAGE, idempotencyKey }, { transport, env: baseEnv() });
    expect(result.ok).toBe(true);
    const init = transport.mock.calls[0][1];
    expect(init.headers['Idempotency-Key']).toBe(idempotencyKey);
    expect(sentKeyHeader(init)).toEqual({ headers: idempotencyKey, request: idempotencyKey });
  });

  it.each([' key-1', 'key-1 ', '\tkey-1', 'key-1\t'])(
    'native Headers would trim %j to another key, so the service rejects it',
    async (idempotencyKey) => {
      // The reason for the rule: fetch would silently send a different key.
      const native = new Headers({ 'Idempotency-Key': idempotencyKey }).get('idempotency-key');
      expect(native).toBe('key-1');
      expect(native).not.toBe(idempotencyKey);

      const transport = respond(200);
      const result = await sendEmail({ ...MESSAGE, idempotencyKey }, { transport, env: baseEnv() });
      expect(result).toEqual(failureOf('invalid_message', false, false));
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, null, 'text', 42])(
    'a non-object message (%s) returns invalid_message',
    async (message) => {
      const transport = respond(200);
      const result = await sendEmail(message, { transport, env: baseEnv() });
      expect(result).toEqual(failureOf('invalid_message', false, false));
      expect(transport).not.toHaveBeenCalled();
    }
  );
});

describe('provider error mapping (AC-5)', () => {
  const cases = [
    [401, failureOf('auth_failed', false, false, { status: 401 })],
    [403, failureOf('auth_failed', false, false, { status: 403 })],
    [400, failureOf('rejected', false, false, { status: 400 })],
    [422, failureOf('rejected', false, false, { status: 422 })],
    [404, failureOf('rejected', false, false, { status: 404 })],
    [500, failureOf('provider_unavailable', false, true, { status: 500 })],
    [503, failureOf('provider_unavailable', false, true, { status: 503 })],
  ];

  it.each(cases)('HTTP %i maps without retrying', async (status, expected) => {
    const transport = respond(status, { name: 'error', message: 'provider says no' });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(expected);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('429 with Retry-After: 30 is rate_limited and retryable', async () => {
    const transport = respond(429, { message: 'slow down' }, { 'Retry-After': '30' });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(
      failureOf('rate_limited', true, false, { status: 429, retryAfterSeconds: 30 })
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('429 without a numeric Retry-After omits retryAfterSeconds', async () => {
    const transport = respond(429, {}, { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('rate_limited', true, false, { status: 429 }));
  });
});

describe('timeouts, network errors and bad responses (AC-6)', () => {
  it('a transport that waits for the abort signal produces timeout', async () => {
    const transport = vi.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        })
    );
    const result = await sendEmail(MESSAGE, { transport, timeoutMs: 20, env: baseEnv() });
    expect(result).toEqual(failureOf('timeout', false, true));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a transport that ignores the signal still times out', async () => {
    const transport = vi.fn(() => new Promise(() => {}));
    const result = await sendEmail(MESSAGE, { transport, timeoutMs: 20, env: baseEnv() });
    expect(result).toEqual(failureOf('timeout', false, true));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a TypeError rejection produces network_error', async () => {
    const transport = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('network_error', false, true));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a non-JSON body', 'definitely not json'],
    ['JSON without an id', {}],
    ['a non-string id', { id: 42 }],
    ['a null id', { id: null }],
    ['an object id', { id: { value: 'x' } }],
    ['JSON null', 'null'],
    ['a JSON string', '"msg_1"'],
  ])('2xx with %s produces bad_response', async (_label, body) => {
    const transport = respond(200, body);
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('bad_response', false, true, { status: 200 }));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  // F5: REQ-2/REQ-6 accept any string id from a 2xx.
  it('2xx with an empty string id is accepted', async () => {
    const transport = respond(200, { id: '' });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual({ ok: true, accepted: true, id: '' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  // F6: the body read is covered by the same timeout and abort handling.
  const erroringBody = (error) =>
    vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error);
            },
          }),
          { status: 200 }
        )
    );

  it.each([
    ['AbortError', new DOMException('aborted', 'AbortError')],
    ['TimeoutError', new DOMException('timed out', 'TimeoutError')],
  ])('a 2xx body read that fails with %s produces timeout', async (_label, error) => {
    const transport = erroringBody(error);
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('timeout', false, true, { status: 200 }));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a 2xx body read that fails for another reason produces bad_response', async () => {
    const transport = erroringBody(new TypeError('terminated'));
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('bad_response', false, true, { status: 200 }));
  });

  it('a 2xx body that never finishes is cut off by the same timeout', async () => {
    const transport = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"id":'));
            },
          }),
          { status: 200 }
        )
    );
    const started = Date.now();
    const result = await sendEmail(MESSAGE, { transport, timeoutMs: 30, env: baseEnv() });
    expect(result).toEqual(failureOf('timeout', false, true, { status: 200 }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  // Remediation 2, item 7: deterministic, no wall clock. AbortSignal.timeout
  // is replaced by a signal the test fires by hand, so the test proves that
  // exactly one budget is created, that the transport gets it, and that
  // firing it after the response arrived ends the body read.
  it('one timeout budget covers the request and the body together', async () => {
    const budget = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);

    let bodyReadStarted;
    const bodyRead = new Promise((resolve) => {
      bodyReadStarted = resolve;
    });
    let transportSignal;
    const transport = vi.fn(async (_url, init) => {
      transportSignal = init.signal;
      return new Response(
        // highWaterMark 0: pull runs only once the service starts reading.
        new ReadableStream(
          {
            pull() {
              bodyReadStarted();
              return new Promise(() => {});
            },
          },
          { highWaterMark: 0 }
        ),
        { status: 200 }
      );
    });

    const pending = sendEmail(MESSAGE, { transport, timeoutMs: 5000, env: baseEnv() });
    await bodyRead;

    // One budget, created once with the caller's timeout, shared with the request.
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(5000);
    expect(transportSignal).toBe(budget.signal);

    // The request has finished and the body read is stalled: still pending.
    const NOT_SETTLED = Symbol('pending');
    expect(await Promise.race([pending, Promise.resolve().then(() => NOT_SETTLED)])).toBe(
      NOT_SETTLED
    );

    // Firing that same budget ends the body read.
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending).toEqual(failureOf('timeout', false, true, { status: 200 }));
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a budget that fires during the request leaves no status and no body read', async () => {
    const budget = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);
    let requestStarted;
    const started = new Promise((resolve) => {
      requestStarted = resolve;
    });
    const transport = vi.fn(() => {
      requestStarted();
      return new Promise(() => {});
    });
    const pending = sendEmail(MESSAGE, { transport, env: baseEnv() });
    await started;
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending).toEqual(failureOf('timeout', false, true));
  });

  it('a transport resolving to something other than a Response produces bad_response', async () => {
    const transport = vi.fn(async () => 'nope');
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('bad_response', false, true));
  });
});

describe('test-mode hard stop (AC-7)', () => {
  const productionLike = {
    NODE_ENV: 'production',
    EMAIL_DELIVERY: 'resend',
    RESEND_API_KEY: 're_9fK2mQ7xLp4Vb8Nc3Rt6Yw1Zs5Hd0Jg',
    EMAIL_FROM: FROM,
    EMAIL_DEV_ALLOWED_RECIPIENTS: TO,
  };

  it('refuses inherited production-like settings without an injected transport', async () => {
    vi.stubEnv('VITEST', 'true');
    for (const [key, value] of Object.entries(productionLike)) {
      vi.stubEnv(key, value);
    }
    const realFetch = vi.fn(() => {
      throw new Error('real fetch must never be called');
    });
    vi.stubGlobal('fetch', realFetch);

    const expected = failureOf('test_transport_required', false, false);
    expect(await sendEmail(MESSAGE)).toEqual(expected);
    expect(await sendEmail(MESSAGE, {})).toEqual(expected);
    expect(await sendEmail(MESSAGE, { enforceAllowlist: true })).toEqual(expected);
    expect(await sendEmail(MESSAGE, { env: { ...productionLike } })).toEqual(expected);
    expect(realFetch).not.toHaveBeenCalled();
  });

  it('an injected env cannot switch off the real test-runtime detection', async () => {
    // No vi.stubEnv: rely on the VITEST variable Vitest itself sets.
    expect(process.env.VITEST).toBeDefined();
    const realFetch = vi.fn(() => {
      throw new Error('real fetch must never be called');
    });
    vi.stubGlobal('fetch', realFetch);
    for (const env of [
      { ...productionLike },
      { ...productionLike, VITEST: undefined, NODE_ENV: 'production' },
      { ...productionLike, NODE_ENV: 'development' },
    ]) {
      expect(await sendEmail(MESSAGE, { env })).toEqual(
        failureOf('test_transport_required', false, false)
      );
    }
    expect(realFetch).not.toHaveBeenCalled();
  });

  it('runs before config validation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('real fetch must never be called');
      })
    );
    const result = await sendEmail(MESSAGE, {
      env: { NODE_ENV: 'test', EMAIL_DELIVERY: 'resend' },
    });
    expect(result).toEqual(failureOf('test_transport_required', false, false));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('non-production recipient guard (AC-8)', () => {
  it.each([
    ['NODE_ENV unset', { NODE_ENV: undefined }],
    ['NODE_ENV development', { NODE_ENV: 'development' }],
  ])('%s refuses an unlisted recipient', async (_label, overrides) => {
    const transport = respond(200);
    const result = await sendEmail(
      { ...MESSAGE, to: 'stranger@example.com' },
      { transport, env: baseEnv(overrides) }
    );
    expect(result).toEqual(failureOf('recipient_not_allowed', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['missing', undefined],
    ['only commas', ' , ,'],
  ])('an %s allowlist allows nobody', async (_label, list) => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, {
      transport,
      env: baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: list }),
    });
    expect(result).toEqual(failureOf('recipient_not_allowed', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it('sends to a listed address regardless of case and whitespace', async () => {
    const transport = respond(200, { id: 'ok' });
    const result = await sendEmail(
      { ...MESSAGE, to: '  TRAVELER@Example.COM ' },
      {
        transport,
        env: baseEnv({
          EMAIL_DEV_ALLOWED_RECIPIENTS: ' other@example.com , Traveler@EXAMPLE.com ',
        }),
      }
    );
    expect(result).toEqual({ ok: true, accepted: true, id: 'ok' });
    expect(JSON.parse(transport.mock.calls[0][1].body).to).toEqual([TO]);
  });

  it('enforceAllowlist: true still refuses an unlisted address in production', async () => {
    const transport = respond(200);
    const result = await sendEmail(
      { ...MESSAGE, to: 'stranger@example.com' },
      { transport, enforceAllowlist: true, env: baseEnv({ NODE_ENV: 'production' }) }
    );
    expect(result).toEqual(failureOf('recipient_not_allowed', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it('production without enforceAllowlist sends to any valid address', async () => {
    const transport = respond(200);
    const result = await sendEmail(
      { ...MESSAGE, to: 'stranger@example.com' },
      { transport, env: baseEnv({ NODE_ENV: 'production', EMAIL_DEV_ALLOWED_RECIPIENTS: '' }) }
    );
    expect(result.ok).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('enforceAllowlist: false cannot loosen the guard outside production', async () => {
    const transport = respond(200);
    const result = await sendEmail(
      { ...MESSAGE, to: 'stranger@example.com' },
      { transport, enforceAllowlist: false, env: baseEnv() }
    );
    expect(result.code).toBe('recipient_not_allowed');
    expect(transport).not.toHaveBeenCalled();
  });

  it('a NODE_ENV that is only production-like is not production', async () => {
    const transport = respond(200);
    const result = await sendEmail(
      { ...MESSAGE, to: 'stranger@example.com' },
      { transport, env: baseEnv({ NODE_ENV: 'Production ' }) }
    );
    expect(result.code).toBe('recipient_not_allowed');
  });
});

describe('logging safety (AC-9)', () => {
  const S = {
    apiKey: 're_SENTINELAPIKEY7f3a9',
    recipient: 'sentinel-recipient-41c@example.com',
    from: 'sentinel-from-5d2@example.com',
    replyTo: 'sentinel-reply-8e1@example.com',
    subject: 'SENTINEL_SUBJECT_b62',
    text: 'SENTINEL_TEXT_0c4',
    html: '<p>SENTINEL_HTML_9a7</p>',
    idempotencyKey: 'SENTINEL_IDEMPOTENCY_3f8',
    url: 'https://example.com/verify?token=SENTINEL_URL_TOKEN_e55',
    displayName: 'SENTINEL_DISPLAY_NAME_a13',
    providerBody: 'SENTINEL_PROVIDER_BODY_d90',
    exception: 'SENTINEL_EXCEPTION_MESSAGE_27b',
  };

  const env = (overrides = {}) => ({
    NODE_ENV: 'development',
    EMAIL_DELIVERY: 'resend',
    RESEND_API_KEY: S.apiKey,
    EMAIL_FROM: `Sentinel Sender <${S.from}>`,
    EMAIL_REPLY_TO: S.replyTo,
    EMAIL_DEV_ALLOWED_RECIPIENTS: S.recipient,
    ...overrides,
  });

  it('never logs or returns sensitive values', async () => {
    const rendered = testNotice.render({
      displayName: S.displayName,
      message: `Confirm here: ${S.url}`,
    });
    const message = {
      to: S.recipient,
      subject: `${S.subject} ${rendered.subject}`,
      text: `${S.text}\n${rendered.text}`,
      html: `${S.html}${rendered.html}`,
      idempotencyKey: S.idempotencyKey,
    };
    const errorBody = JSON.stringify({ name: 'validation_error', message: S.providerBody });

    const results = [
      await sendEmail(message, { transport: respond(200, { id: 'msg_safe' }), env: env() }),
      await sendEmail(message, { env: env({ EMAIL_DELIVERY: 'log' }) }),
      await sendEmail(message, { transport: respond(401, errorBody), env: env() }),
      await sendEmail(message, { transport: respond(503, errorBody), env: env() }),
      await sendEmail(message, {
        transport: vi.fn(async () => {
          throw new TypeError(S.exception);
        }),
        env: env(),
      }),
      await sendEmail(message, { env: env({ EMAIL_DELIVERY: 'disabled' }) }),
    ];

    expect(results.map((r) => (r.ok && r.accepted ? 'accepted' : (r.mode ?? r.code)))).toEqual([
      'accepted',
      'log',
      'auth_failed',
      'provider_unavailable',
      'network_error',
      'not_configured',
    ]);

    const logs = loggedOutput();
    // Exactly one structured record per send, nothing else, unfiltered.
    const calls = allConsoleCalls();
    expect(calls).toHaveLength(results.length);
    for (const [, args] of calls) {
      expect(args).toHaveLength(1);
      expect(args[0].startsWith('[email] send ')).toBe(true);
    }

    const serializedResults = JSON.stringify(results);
    for (const sentinel of Object.values(S)) {
      expect(logs).not.toContain(sentinel);
      expect(serializedResults).not.toContain(sentinel);
    }
    // Partial markers too, in case a value is escaped or truncated.
    for (const marker of ['SENTINEL', 'sentinel', 'Bearer', 'api.resend.com']) {
      expect(logs).not.toContain(marker);
      expect(serializedResults).not.toContain(marker);
    }
  });

  it('logs only mode, outcome, status, duration and the id digest', async () => {
    await sendEmail(MESSAGE, { transport: respond(200, { id: 'msg_fields' }), env: baseEnv() });
    const line = loggedOutput()
      .split('\n')
      .find((l) => l.startsWith('[email] send '));
    const entry = JSON.parse(line.slice('[email] send '.length));
    expect(Object.keys(entry).sort()).toEqual([
      'durationMs',
      'idSha256',
      'mode',
      'outcome',
      'status',
    ]);
    expect(entry).toMatchObject({
      mode: 'resend',
      outcome: 'accepted',
      status: 200,
      idSha256: providerIdDigest('msg_fields'),
    });
    expect(line).not.toContain('msg_fields');
  });
});

// REQ-9 as amended in remediation 2: the raw provider id is never logged;
// only SHA-256(JSON.stringify(id)) is. The result keeps the exact id.
describe('provider id logging (F9, remediation 2 item 1)', () => {
  const logEntryFor = async (id) => {
    vi.clearAllMocks();
    const result = await sendEmail(MESSAGE, {
      transport: respond(200, { id }),
      env: baseEnv(),
    });
    expect(result).toEqual({ ok: true, accepted: true, id });
    const calls = allConsoleCalls();
    expect(calls).toHaveLength(1);
    const [, args] = calls[0];
    expect(args).toHaveLength(1);
    expect(args[0]).toMatch(PRINTABLE_ASCII_LINE);
    return { line: args[0], entry: JSON.parse(args[0].slice('[email] send '.length)) };
  };

  const jsonSha256 = (value) =>
    createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
  const rawUtf8Sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

  it('providerIdDigest is SHA-256 over JSON.stringify(id)', () => {
    for (const id of ['', 'msg_1', 'a\nb', '\ud800']) {
      expect(providerIdDigest(id)).toBe(jsonSha256(id));
      expect(providerIdDigest(id)).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  // Ids that look plain used to be logged verbatim. Every shape is digest-only.
  it.each([
    ['a UUID', '4ef9a417-02e9-4d39-ad75-9611e0fcc33c'],
    ['a plain token', 're_SENTINELAPIKEY7f3a9'],
    ['a plain id carrying a synthetic secret', 'SENTINEL_TOKEN_9f2.c0ffee:42'],
    ['an empty id', ''],
    ['an id with an email address', 'sentinel-victim@example.com'],
    ['a 128 character plain id', `SENTINEL${'x'.repeat(120)}`],
  ])('logs %s only as a digest, never raw', async (_label, id) => {
    const { line, entry } = await logEntryFor(id);
    expect(entry).not.toHaveProperty('id');
    expect(entry.idSha256).toBe(jsonSha256(id));
    if (id !== '') {
      expect(line).not.toContain(id);
      expect(loggedOutput()).not.toContain(id);
    }
    for (const marker of ['SENTINEL', 'sentinel', 'example.com', '4ef9a417']) {
      expect(loggedOutput()).not.toContain(marker);
    }
  });

  it('keeps ids that differ only by control characters or length distinct', async () => {
    const long = 'a'.repeat(200);
    const ids = [
      'ab',
      'a\nb',
      'a\rb',
      'a\u001b[31mb',
      'a\u009bb',
      'a\u202eb',
      `${long}1`,
      `${long}2`,
    ];
    const logged = [];
    for (const id of ids) {
      const { entry } = await logEntryFor(id);
      expect(entry.idSha256).toBe(jsonSha256(id));
      logged.push(entry.idSha256);
    }
    expect(new Set(logged).size).toBe(ids.length);
  });

  // The three collision cases: UTF-8 encoding replaces every lone surrogate
  // with U+FFFD, so these pairs hashed identically under the old digest.
  it.each([
    ['lone high surrogate vs U+FFFD', 'msg_\ud800_1', 'msg_�_1'],
    ['lone low surrogate vs U+FFFD', 'msg_\udc00_1', 'msg_�_1'],
    ['lone high vs lone low surrogate', 'msg_\ud800_1', 'msg_\udc00_1'],
  ])('%s get different digests', async (_label, a, b) => {
    expect(a).not.toBe(b);
    // Proof the case is real: a raw UTF-8 digest cannot tell them apart.
    expect(rawUtf8Sha256(a)).toBe(rawUtf8Sha256(b));

    const first = await logEntryFor(a);
    const second = await logEntryFor(b);
    expect(first.entry.idSha256).toBe(jsonSha256(a));
    expect(second.entry.idSha256).toBe(jsonSha256(b));
    expect(first.entry.idSha256).not.toBe(second.entry.idSha256);
  });

  it('a reversed surrogate pair is also kept apart from two U+FFFD', async () => {
    const a = '\udc00\ud800';
    const b = '��';
    expect(rawUtf8Sha256(a)).toBe(rawUtf8Sha256(b));
    expect((await logEntryFor(a)).entry.idSha256).not.toBe((await logEntryFor(b)).entry.idSha256);
  });

  it('never lets provider-supplied id contents into the log', async () => {
    const hostile =
      'SENTINEL_ID sentinel-victim@example.com\n[email] send {"forged":true}\u001b[2J';
    const { entry } = await logEntryFor(hostile);
    expect(entry).not.toHaveProperty('id');
    expect(entry.idSha256).toBe(jsonSha256(hostile));
    const logs = loggedOutput();
    for (const marker of ['SENTINEL', 'sentinel', 'example.com', 'forged', '\u001b', '\n']) {
      expect(logs).not.toContain(marker);
    }
  });
});

describe('per-call logger option', () => {
  it('sends the one record to the given logger and nothing to console', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const result = await sendEmail(MESSAGE, {
      transport: respond(200, { id: 'msg_logger' }),
      env: baseEnv(),
      logger,
    });
    expect(result).toEqual({ ok: true, accepted: true, id: 'msg_logger' });
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info.mock.calls[0][0].startsWith('[email] send ')).toBe(true);
    expect(allConsoleCalls()).toEqual([]);
  });

  it.each([
    ['null', null],
    ['a function', () => {}],
    ['missing warn', { info: () => {} }],
    ['a non-function info', { info: 'x', warn: () => {} }],
  ])('a malformed logger (%s) is invalid_config and logs to console', async (_label, logger) => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv(), logger });
    expect(result).toEqual(failureOf('invalid_config', false, false));
    expect(transport).not.toHaveBeenCalled();
    expect(allConsoleCalls()).toHaveLength(1);
  });
});

describe('smoke script (AC-13, F7, F8)', () => {
  const SMOKE_TO = 'smoke-inbox@example.com';
  const smokeEnv = (overrides = {}) =>
    baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: SMOKE_TO, EMAIL_SMOKE_TO: SMOKE_TO, ...overrides });

  const runSmoke = async (
    argv,
    env,
    sendResult = { ok: true, accepted: true, id: 'msg_smoke' }
  ) => {
    const send = vi.fn(async () => sendResult);
    const lines = [];
    const exitCode = await smoke.run({ argv, env, send, write: (line) => lines.push(line) });
    return { exitCode, send, lines };
  };

  it.each([
    ['trailing LF', `${SMOKE_TO}\n`],
    ['trailing CR', `${SMOKE_TO}\r`],
    ['embedded CRLF', `${SMOKE_TO}\r\nBcc: other@example.com`],
  ])('rejects EMAIL_SMOKE_TO with a %s before normalizing', async (_label, raw) => {
    expect(smoke.preflight(smokeEnv({ EMAIL_SMOKE_TO: raw }))).toEqual({
      ok: false,
      code: 'invalid_config',
    });
    const { exitCode, send, lines } = await runSmoke(['--send'], smokeEnv({ EMAIL_SMOKE_TO: raw }));
    expect(exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(lines).toEqual(['{"code":"invalid_config","accepted":false,"id":null}']);
  });

  it('without --send reports ready and never sends', async () => {
    const { exitCode, send, lines } = await runSmoke([], smokeEnv());
    expect(exitCode).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(lines).toEqual(['{"code":"ready","accepted":false,"id":null}']);
  });

  it.each(['production', 'development', undefined])(
    'refuses an EMAIL_SMOKE_TO that is not on the allowlist (NODE_ENV=%s)',
    async (nodeEnv) => {
      const env = smokeEnv({ NODE_ENV: nodeEnv, EMAIL_DEV_ALLOWED_RECIPIENTS: TO });
      const { exitCode, send, lines } = await runSmoke(['--send'], env);
      expect(exitCode).toBe(1);
      expect(send).not.toHaveBeenCalled();
      expect(lines).toEqual(['{"code":"recipient_not_allowed","accepted":false,"id":null}']);
    }
  );

  it('refuses unless EMAIL_DELIVERY is resend', async () => {
    const { exitCode, send } = await runSmoke(['--send'], smokeEnv({ EMAIL_DELIVERY: 'log' }));
    expect(exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('with --send sends once with enforceAllowlist even in production', async () => {
    const env = smokeEnv({ NODE_ENV: 'production' });
    const { exitCode, send, lines } = await runSmoke(['--send'], env);
    expect(exitCode).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    const [message, options] = send.mock.calls[0];
    expect(message.to).toBe(SMOKE_TO);
    expect(options).toEqual({
      enforceAllowlist: true,
      env,
      logger: { info: expect.any(Function), warn: expect.any(Function) },
    });
    expect(lines).toEqual(['{"code":"accepted","accepted":true,"id":"msg_smoke"}']);
  });

  it('prints a hostile provider id as one escaped, reversible line', async () => {
    const id = 'msg\n{"code":"forged"}\u001b[31m\r\u009b2J\u202e';
    const { lines } = await runSmoke(['--send'], smokeEnv(), { ok: true, accepted: true, id });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(PRINTABLE_ASCII_LINE);
    expect(JSON.parse(lines[0])).toEqual({ code: 'accepted', accepted: true, id });
  });

  // Remediation 2, item 6: the smoke run must not mute or replace the global
  // console, so concurrent work keeps logging while a send is in flight.
  it('never touches the global console, even while a send is in flight', async () => {
    const { info, warn, log } = console;
    let releaseSmoke;
    const smokeGate = new Promise((resolve) => {
      releaseSmoke = resolve;
    });
    let smokeInFlight;
    const smokeStarted = new Promise((resolve) => {
      smokeInFlight = resolve;
    });
    const smokeTransport = vi.fn(async () => {
      smokeInFlight();
      await smokeGate;
      return new Response(JSON.stringify({ id: 'msg_smoke_concurrent' }), { status: 200 });
    });
    // The real service, with a held transport for the smoke send.
    const send = (message, options) =>
      sendEmail(message, { ...options, transport: smokeTransport });
    const lines = [];
    const smokeRun = smoke.run({
      argv: ['--send'],
      env: smokeEnv(),
      send,
      write: (line) => lines.push(line),
    });
    await smokeStarted;

    // While the smoke send is pending, the global console is unchanged...
    expect(console.info).toBe(info);
    expect(console.warn).toBe(warn);
    expect(console.log).toBe(log);

    // ...and an unrelated concurrent send still logs through it.
    const other = await sendEmail(MESSAGE, {
      transport: respond(200, { id: 'msg_other' }),
      env: baseEnv(),
    });
    expect(other).toEqual({ ok: true, accepted: true, id: 'msg_other' });
    const duringSmoke = allConsoleCalls();
    expect(duringSmoke).toHaveLength(1);
    expect(duringSmoke[0][0]).toBe('info');
    expect(JSON.parse(duringSmoke[0][1][0].slice('[email] send '.length)).idSha256).toBe(
      providerIdDigest('msg_other')
    );

    // A concurrent failure is still logged as a warning.
    await sendEmail(MESSAGE, { transport: respond(401), env: baseEnv() });
    expect(allConsoleCalls().map(([method]) => method)).toEqual(['info', 'warn']);

    releaseSmoke();
    expect(await smokeRun).toBe(0);
    expect(lines).toEqual(['{"code":"accepted","accepted":true,"id":"msg_smoke_concurrent"}']);
    // The smoke send's own record went to its silent logger, not console.
    expect(allConsoleCalls()).toHaveLength(2);
    expect(console.info).toBe(info);
    expect(console.warn).toBe(warn);
  });

  it('with the real service and no transport, a test run still cannot send', async () => {
    const realFetch = vi.fn(() => {
      throw new Error('real fetch must never be called');
    });
    vi.stubGlobal('fetch', realFetch);
    const lines = [];
    const exitCode = await smoke.run({
      argv: ['--send'],
      env: smokeEnv({ NODE_ENV: 'production' }),
      write: (line) => lines.push(line),
    });
    expect(exitCode).toBe(1);
    expect(lines).toEqual(['{"code":"test_transport_required","accepted":false,"id":null}']);
    expect(realFetch).not.toHaveBeenCalled();
  });
});

describe('templates (AC-10)', () => {
  it('escapeHtml escapes all five characters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
    expect(escapeHtml('plain')).toBe('plain');
  });

  it('testNotice renders a subject, text and html inside the WanderWise layout', () => {
    const out = testNotice.render({ displayName: 'Robin', message: 'Pack light.' });
    expect(out.subject.length).toBeGreaterThan(0);
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.html.length).toBeGreaterThan(0);
    expect(out.html).toContain('data-layout="wanderwise"');
    expect(out.html).toContain('WanderWise');
    expect(out.text).toContain('Pack light.');
    expect(out.html).toContain('Pack light.');
  });

  it('escapes hostile input in html and keeps line breaks out of the subject', () => {
    const out = testNotice.render({
      displayName: `Eve <script>alert("x")</script> & 'co'\r\nBcc: victim@example.com`,
      message: `<script>alert('m')</script> & "quoted"`,
    });
    expect(out.html).not.toContain('<script>');
    expect(out.html).toContain('&lt;script&gt;');
    expect(out.html).toContain('&amp;');
    expect(out.html).toContain('&quot;');
    expect(out.html).toContain('&#39;');
    expect(out.subject).not.toMatch(/[\r\n]/);
  });

  it('renders output the service accepts', async () => {
    const out = testNotice.render({ displayName: 'Robin\r\n', message: 'Line one\nLine two' });
    const transport = respond(200);
    const result = await sendEmail({ to: TO, ...out }, { transport, env: baseEnv() });
    expect(result.ok).toBe(true);
  });

  it('falls back to defaults for missing or non-string params', () => {
    const out = testNotice.render({ displayName: 42, message: null });
    expect(out.subject.length).toBeGreaterThan(0);
    expect(out.text.length).toBeGreaterThan(0);
    expect(testNotice.render().subject.length).toBeGreaterThan(0);
  });
});

describe('never rejects (AC-11)', () => {
  it('a transport that throws synchronously resolves to ok:false', async () => {
    const transport = vi.fn(() => {
      throw new Error('boom');
    });
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('network_error');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a string', 'nope'],
    ['a number', 42],
    ['null', null],
    ['an array', []],
    ['a non-function transport', { transport: 'fetch' }],
    ['a negative timeout', { timeoutMs: -5 }],
    ['a NaN timeout', { timeoutMs: Number.NaN }],
    ['a string timeout', { timeoutMs: '100' }],
    ['a non-boolean enforceAllowlist', { enforceAllowlist: 'yes' }],
    ['a non-object env', { env: 'production' }],
  ])('malformed options (%s) resolve to ok:false', async (_label, options) => {
    const result = await sendEmail(MESSAGE, options);
    expect(result).toEqual(failureOf('invalid_config', false, false));
  });

  it('a message whose fields throw resolves to ok:false', async () => {
    const hostile = {
      get to() {
        throw new Error('getter exploded');
      },
    };
    const transport = respond(200);
    await expect(sendEmail(hostile, { transport, env: baseEnv() })).resolves.toMatchObject({
      ok: false,
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it('an env that throws on read resolves to ok:false', async () => {
    const env = new Proxy(
      {},
      {
        get() {
          throw new Error('env exploded');
        },
      }
    );
    await expect(sendEmail(MESSAGE, { transport: respond(200), env })).resolves.toMatchObject({
      ok: false,
    });
  });
});

// WW-02B.2 (REQ-17) narrows this test: only the email verification router
// may load server/email, and only emailService and the verification
// template. The scan also catches the index form require('../email').
const ISOLATION_SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATION_EMAIL_DIR = path.join(ISOLATION_SERVER_DIR, 'email');
const ISOLATION_ALLOWED = Object.freeze({
  [path.join(ISOLATION_SERVER_DIR, 'routes', 'email-verification.router.js')]: [
    'emailService',
    'templates/emailVerification',
  ],
});

// Every server/email module a source file loads, as paths relative to
// server/email without '.js' ('index' for the directory itself). Resolves
// relative require/import specifiers against the file's directory, and
// flags any path.join/path.resolve require that names an 'email' segment.
const emailModulesLoadedBy = (file, source) => {
  const found = [];
  const literal = /\b(?:require|import)\s*\(\s*(['"`])([^'"`]+)\1\s*\)|\bfrom\s+(['"])([^'"]+)\3/g;
  for (const match of source.matchAll(literal)) {
    const spec = match[2] ?? match[4];
    if (!spec.startsWith('.') && !path.isAbsolute(spec)) continue;
    const resolved = path.resolve(path.dirname(file), spec);
    const rel = path.relative(ISOLATION_EMAIL_DIR, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const name = rel.split(path.sep).join('/').replace(/\.js$/, '').replace(/\/$/, '');
    found.push(name === '' ? 'index' : name.replace(/\/index$/, '') || 'index');
  }
  const computed =
    /\brequire\s*\(\s*path\.(?:join|resolve)\([^)]*['"](?:[^'"]*\/)?email(?:\/[^'"]*)?['"]/g;
  for (const match of source.matchAll(computed)) found.push(`computed:${match[0]}`);
  return found;
};

const isolationFiles = () => {
  const files = [
    path.join(ISOLATION_SERVER_DIR, 'server.js'),
    path.join(ISOLATION_SERVER_DIR, 'app.js'),
  ];
  for (const dir of ['routes', 'modules', 'strategies']) {
    const full = path.join(ISOLATION_SERVER_DIR, dir);
    for (const name of fs.readdirSync(full)) {
      if (name.endsWith('.js')) files.push(path.join(full, name));
    }
  }
  return files;
};

const isolationOffenders = (files, read = (file) => fs.readFileSync(file, 'utf8')) =>
  files.flatMap((file) => {
    const allowed = ISOLATION_ALLOWED[file] ?? [];
    return emailModulesLoadedBy(file, read(file))
      .filter((name) => !allowed.includes(name))
      .map((name) => `${path.relative(ISOLATION_SERVER_DIR, file)} -> ${name}`);
  });

describe('isolation (AC-12)', () => {
  it('only the email verification router loads server/email, and only its two modules', () => {
    const files = isolationFiles();
    expect(files).toContain(path.join(ISOLATION_SERVER_DIR, 'app.js'));
    expect(isolationOffenders(files)).toEqual([]);
    const router = Object.keys(ISOLATION_ALLOWED)[0];
    const loaded = emailModulesLoadedBy(router, fs.readFileSync(router, 'utf8'));
    expect([...new Set(loaded)].sort()).toEqual(['emailService', 'templates/emailVerification']);
  });
});

describe('isolation scan catches every form (WW-02B.2, AC-22)', () => {
  const at = (...parts) => path.join(ISOLATION_SERVER_DIR, ...parts);
  const offendersFor = (file, source) => isolationOffenders([file], () => source);

  it.each([
    ['server.js', at('server.js'), "require('./email');"],
    ['server.js (emailService)', at('server.js'), "require('./email/emailService');"],
    ['app.js', at('app.js'), "const e = require('./email/index.js');"],
    ['another route, index form', at('routes', 'user.router.js'), "require('../email')"],
    ['another route, trailing slash', at('routes', 'trip.router.js'), 'require("../email/")'],
    ['another route, config', at('routes', 'trip.router.js'), "require('../email/config')"],
    ['a module', at('modules', 'email-verification.js'), "require('../email/emailService')"],
    ['a module, index form', at('modules', 'app-origin.js'), "require('../email')"],
    ['a strategy', at('strategies', 'user.strategy.js'), "require('../email/results.js')"],
    ['an import', at('routes', 'user.router.js'), "import x from '../email/emailService.js';"],
    ['a dynamic import', at('modules', 'pool.js'), "await import('../email')"],
    [
      'a computed path',
      at('modules', 'pool.js'),
      "require(path.join(__dirname, '../email/emailService'))",
    ],
  ])('flags %s', (_label, file, source) => {
    expect(offendersFor(file, source)).not.toEqual([]);
  });

  it.each([
    ['config', "require('../email/config')"],
    ['the index form', "require('../email')"],
    ['another template', "require('../email/templates/testNotice')"],
    ['the adapter', "require('../email/resendAdapter')"],
  ])('flags the verification router loading %s', (_label, source) => {
    expect(offendersFor(Object.keys(ISOLATION_ALLOWED)[0], source)).not.toEqual([]);
  });

  it('allows the verification router its two modules, and unrelated email modules', () => {
    const router = Object.keys(ISOLATION_ALLOWED)[0];
    expect(
      offendersFor(
        router,
        "require('../email/emailService');\nrequire('../email/templates/emailVerification.js');"
      )
    ).toEqual([]);
    // server/modules/email.js is not server/email.
    expect(offendersFor(at('routes', 'user.router.js'), "require('../modules/email')")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// WW-02B.1: independent audit findings AG-1 to AG-6.
// ---------------------------------------------------------------------------

// AG-6.1: a controlled transport that does what native fetch does first:
// build a real Node Request from the generated url and options. A Request
// that cannot be built rejects, just as fetch would. No network is touched.
const requestTransport = (status = 200, body = { id: 'msg_request' }) => {
  const requests = [];
  const transport = vi.fn(async (url, init) => {
    const request = new Request(url, init);
    requests.push({ request, body: JSON.parse(await request.text()) });
    return new Response(JSON.stringify(body), { status });
  });
  return { transport, requests };
};

// Lets queued promise callbacks and a macrotask run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('real Request objects from generated options (AG-6.1)', () => {
  it('the generated options build a real Request with the expected fields', async () => {
    const { transport, requests } = requestTransport();
    const result = await sendEmail(
      { ...MESSAGE, idempotencyKey: 'order 42 / confirm' },
      { transport, env: baseEnv({ EMAIL_REPLY_TO: 'help@example.com' }) }
    );
    expect(result).toEqual({ ok: true, accepted: true, id: 'msg_request' });
    expect(requests).toHaveLength(1);
    const [{ request, body }] = requests;
    expect(request.url).toBe(RESEND_URL);
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('error');
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(request.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(request.headers.get('idempotency-key')).toBe('order 42 / confirm');
    expect(body).toEqual({
      from: FROM,
      to: [TO],
      subject: MESSAGE.subject,
      text: MESSAGE.text,
      html: MESSAGE.html,
      reply_to: 'help@example.com',
    });
  });
});

describe('API key validation (AG-1)', () => {
  // Why the rule exists, shown with the real Node Request: some malformed
  // keys make it throw (which used to surface as an ambiguous network_error
  // after the transport was already called), and some are sent unchanged.
  const buildAuthorization = (key) =>
    new Request(RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    }).headers.get('authorization');

  it('native Request throws on some malformed keys and silently sends others', () => {
    for (const key of ['re_a\u0000b', 're_a\u200bb', 're_a\u2013b', 're_a\u{1F600}']) {
      expect(() => buildAuthorization(key)).toThrow(TypeError);
    }
    for (const key of ['re_a\u007fb', 're_a\u0085b', 're_a\u009bb']) {
      expect(buildAuthorization(key)).toBe(`Bearer ${key}`);
    }
  });

  it.each([
    ['NUL', 're_abc\u0000def'],
    ['SOH', 're_abc\u0001def'],
    ['ESC', 're_abc\u001b[31m'],
    ['a tab', 're_abc\tdef'],
    ['a space', 're_abc def'],
    ['a leading space', ' re_abcdef'],
    ['a trailing space', 're_abcdef '],
    ['DEL', 're_abc\u007fdef'],
    ['C1 NEL', 're_abc\u0085def'],
    ['C1 CSI', 're_abc\u009bdef'],
    ['a no-break space', 're_abc\u00a0def'],
    ['a zero-width space', 're_abc\u200bdef'],
    ['a zero-width joiner', 're_abc\u200ddef'],
    ['a byte order mark', '\ufeffre_abcdef'],
    ['a bidi override', 're_abc\u202edef'],
    ['an en dash', 're_abc\u2013def'],
    ['a typographic quote', 're_abc\u2019def'],
    ['an ideographic space', 're_abc\u3000def'],
    ['an emoji', 're_abc\u{1F511}'],
    ['a Latin-1 letter', 're_abcdéf'],
    ['a lone surrogate', 're_abc\ud800'],
  ])('a key with %s is invalid_config before any request', async (_label, key) => {
    const { transport, requests } = requestTransport();
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv({ RESEND_API_KEY: key }) });
    expect(result).toEqual(failureOf('invalid_config', false, false));
    expect(transport).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it.each([
    ['a re_ key', 're_unit_test_key_0001'],
    ['a key without the re_ prefix', 'synthetic-key-without-prefix'],
    ['one character', 'k'],
    [
      'every printable ASCII character',
      Array.from({ length: 94 }, (_, i) => String.fromCharCode(0x21 + i)).join(''),
    ],
    ['a long key', `re_${'x'.repeat(509)}`],
  ])('accepts %s and sends it unchanged through a real Request', async (_label, key) => {
    const { transport, requests } = requestTransport();
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv({ RESEND_API_KEY: key }) });
    expect(result.ok).toBe(true);
    expect(requests[0].request.headers.get('authorization')).toBe(`Bearer ${key}`);
  });
});

describe('recipient and allowlist validation (AG-2)', () => {
  const malformedRecipients = [
    ['angle brackets', '<victim@example.com>'],
    ['a display name', 'Name <victim@example.com>'],
    ['a quoted display name', '"Name" <victim@example.com>'],
    ['a quoted local part', '"victim"@example.com'],
    ['a comma', 'a,victim@example.com'],
    ['a semicolon', 'a;victim@example.com'],
    ['two addresses', 'a@example.com,victim@example.com'],
    ['a comment', 'victim(x)@example.com'],
    ['a colon', 'group:victim@example.com'],
    ['square brackets', 'victim@[127.0.0.1]'],
    ['a backslash', 'vic\\tim@example.com'],
    ['a trailing LF', 'victim@example.com\n'],
    ['a leading CR', '\rvictim@example.com'],
    ['an embedded CRLF', 'victim@example.com\r\nBcc: x@example.com'],
    ['a trailing tab', 'victim@example.com\t'],
    ['a NUL', 'vic\u0000tim@example.com'],
    ['an ESC', 'vic\u001btim@example.com'],
    ['a DEL', 'vic\u007ftim@example.com'],
    ['a C1 control', 'vic\u0085tim@example.com'],
    ['a zero-width space', 'vic\u200btim@example.com'],
    ['a bidi override', 'vic\u202etim@example.com'],
    ['a left-to-right mark', 'victim@example.com\u200e'],
    ['a byte order mark', '\ufeffvictim@example.com'],
    ['a surrounding no-break space', '\u00a0victim@example.com'],
    ['a line separator', 'victim@example.com\u2028'],
    ['a lone surrogate', 'vic\ud800tim@example.com'],
  ];

  it.each(malformedRecipients)(
    'a recipient with %s is invalid_message outside production',
    async (_label, to) => {
      const { transport } = requestTransport();
      const result = await sendEmail(
        { ...MESSAGE, to },
        { transport, env: baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: `${TO},victim@example.com` }) }
      );
      expect(result).toEqual(failureOf('invalid_message', false, false));
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it.each(malformedRecipients)(
    'a recipient with %s is invalid_message in production with no allowlist',
    async (_label, to) => {
      const { transport } = requestTransport();
      const result = await sendEmail(
        { ...MESSAGE, to },
        { transport, env: baseEnv({ NODE_ENV: 'production', EMAIL_DEV_ALLOWED_RECIPIENTS: '' }) }
      );
      expect(result).toEqual(failureOf('invalid_message', false, false));
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['surrounding spaces and mixed case', '  Victim@Example.COM ', 'victim@example.com'],
    ['plus addressing', 'victim+trip@example.com', 'victim+trip@example.com'],
    ['an international address', 'Zoë@Exämple.com', 'zoë@exämple.com'],
  ])('a recipient with %s is normalized and sent', async (_label, to, expected) => {
    const { transport, requests } = requestTransport();
    const result = await sendEmail(
      { ...MESSAGE, to },
      { transport, env: baseEnv({ NODE_ENV: 'production', EMAIL_DEV_ALLOWED_RECIPIENTS: '' }) }
    );
    expect(result.ok).toBe(true);
    expect(requests[0].body.to).toEqual([expected]);
  });

  const malformedEntries = [
    ['not an address', 'not-an-address'],
    ['angle brackets', '<other@example.com>'],
    ['a display name', 'Other <other@example.com>'],
    ['a quoted local part', '"other"@example.com'],
    ['a tab', '\tother@example.com'],
    ['a zero-width space', 'other@example.com\u200b'],
    ['a C1 control', 'other\u0085@example.com'],
    ['a bidi override', 'oth\u202eer@example.com'],
    ['a no-break space', 'other@example.com\u00a0'],
    ['a bare @', '@'],
  ];

  it.each(malformedEntries)(
    'an allowlist entry with %s is invalid_config, never silently dropped',
    async (_label, entry) => {
      const list = `${TO}, ${entry}`;
      expect(readEmailConfig(baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: list }))).toEqual({
        ok: false,
        mode: 'resend',
        code: 'invalid_config',
      });
      // The listed, valid recipient is still refused: the whole config is bad.
      for (const env of [
        baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: list }),
        baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: list, NODE_ENV: 'production' }),
      ]) {
        for (const enforceAllowlist of [false, true]) {
          const { transport } = requestTransport();
          const result = await sendEmail(MESSAGE, { transport, env, enforceAllowlist });
          expect(result).toEqual(failureOf('invalid_config', false, false));
          expect(transport).not.toHaveBeenCalled();
        }
      }
    }
  );

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['spaces only', '   '],
    ['commas and spaces only', ', ,  ,'],
  ])('an %s allowlist is valid config that authorizes nobody', async (_label, list) => {
    const config = readEmailConfig(baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: list }));
    expect(config).toMatchObject({ ok: true, allowlist: [] });
    const { transport } = requestTransport();
    const result = await sendEmail(MESSAGE, {
      transport,
      env: baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: list }),
    });
    expect(result).toEqual(failureOf('recipient_not_allowed', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it('allowlist entries are normalized for case and surrounding spaces', () => {
    const config = readEmailConfig(
      baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: '  A@Example.com ,b@EXAMPLE.com,, ' })
    );
    expect(config).toMatchObject({ ok: true, allowlist: ['a@example.com', 'b@example.com'] });
  });

  describe('EMAIL_SMOKE_TO', () => {
    const smokeEnv = (overrides = {}) =>
      baseEnv({
        EMAIL_DEV_ALLOWED_RECIPIENTS: 'smoke-inbox@example.com',
        EMAIL_SMOKE_TO: 'smoke-inbox@example.com',
        ...overrides,
      });

    it.each([
      ['unset', undefined],
      ['empty', ''],
      ['angle brackets', '<smoke-inbox@example.com>'],
      ['a display name', 'Smoke <smoke-inbox@example.com>'],
      ['a quoted local part', '"smoke"@example.com'],
      ['two addresses', 'smoke-inbox@example.com,other@example.com'],
      ['a trailing tab', 'smoke-inbox@example.com\t'],
      ['a C1 control', 'smoke-inbox\u0085@example.com'],
      ['a zero-width space', 'smoke-inbox@example.com\u200b'],
    ])('EMAIL_SMOKE_TO with %s is invalid_config and never sends', async (_label, smokeTo) => {
      expect(smoke.preflight(smokeEnv({ EMAIL_SMOKE_TO: smokeTo }))).toEqual({
        ok: false,
        code: 'invalid_config',
      });
      const send = vi.fn();
      const lines = [];
      const exitCode = await smoke.run({
        argv: ['--send'],
        env: smokeEnv({ EMAIL_SMOKE_TO: smokeTo }),
        send,
        write: (line) => lines.push(line),
      });
      expect(exitCode).toBe(1);
      expect(send).not.toHaveBeenCalled();
      expect(lines).toEqual(['{"code":"invalid_config","accepted":false,"id":null}']);
    });

    it.each(['<smoke@example.com>', '"smoke"@example.com', 'smoke@example.com\u200b'])(
      'a malformed %j cannot pass by being on the enforced allowlist too',
      async (value) => {
        const env = smokeEnv({
          NODE_ENV: 'production',
          EMAIL_DEV_ALLOWED_RECIPIENTS: value,
          EMAIL_SMOKE_TO: value,
        });
        expect(smoke.preflight(env)).toEqual({ ok: false, code: 'invalid_config' });
        // Even calling the service directly with the enforced allowlist fails.
        const { transport } = requestTransport();
        const result = await sendEmail(
          { ...MESSAGE, to: value },
          { transport, env, enforceAllowlist: true }
        );
        expect(result.ok).toBe(false);
        expect(transport).not.toHaveBeenCalled();
      }
    );

    it('a malformed allowlist entry stops the smoke run before it sends', async () => {
      const env = smokeEnv({
        NODE_ENV: 'production',
        EMAIL_DEV_ALLOWED_RECIPIENTS: 'smoke-inbox@example.com, <x@example.com>',
      });
      const send = vi.fn();
      const lines = [];
      expect(await smoke.run({ argv: ['--send'], env, send, write: (l) => lines.push(l) })).toBe(1);
      expect(send).not.toHaveBeenCalled();
      expect(lines).toEqual(['{"code":"invalid_config","accepted":false,"id":null}']);
    });

    it('a padded, mixed-case EMAIL_SMOKE_TO is normalized and sent with the enforced allowlist', async () => {
      const env = smokeEnv({
        NODE_ENV: 'production',
        EMAIL_SMOKE_TO: '  Smoke-Inbox@Example.com ',
      });
      const { transport, requests } = requestTransport(200, { id: 'msg_smoke_norm' });
      const send = (message, options) => sendEmail(message, { ...options, transport });
      const lines = [];
      expect(await smoke.run({ argv: ['--send'], env, send, write: (l) => lines.push(l) })).toBe(0);
      expect(requests[0].body.to).toEqual(['smoke-inbox@example.com']);
      expect(lines).toEqual(['{"code":"accepted","accepted":true,"id":"msg_smoke_norm"}']);
    });
  });
});

describe('Unicode-safe template rendering (AG-3)', () => {
  const EMOJI = '\u{1F600}';
  const nameIn = (subject) => subject.slice('WanderWise test notice for '.length);
  const C0_C1_DEL = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex

  it.each([
    ['an emoji as the 80th character', `${'a'.repeat(79)}${EMOJI}`, `${'a'.repeat(79)}${EMOJI}`],
    ['an emoji as the 81st character', `${'a'.repeat(80)}${EMOJI}`, 'a'.repeat(80)],
    [
      'an emoji straddling 80 code units',
      `${'a'.repeat(79)}${EMOJI}${EMOJI}`,
      `${'a'.repeat(79)}${EMOJI}`,
    ],
    ['only astral characters', EMOJI.repeat(100), EMOJI.repeat(80)],
    ['a CJK extension B character', `${'b'.repeat(79)}\u{20000}z`, `${'b'.repeat(79)}\u{20000}`],
  ])('truncation with %s never splits a surrogate pair', (_label, displayName, expected) => {
    const { subject } = testNotice.render({ displayName });
    expect(subject.isWellFormed()).toBe(true);
    expect(nameIn(subject)).toBe(expected);
    expect(Array.from(nameIn(subject)).length).toBeLessThanOrEqual(80);
  });

  it('truncate counts code points', () => {
    expect(truncate(`a${EMOJI}b`, 2)).toBe(`a${EMOJI}`);
    expect(truncate(`a${EMOJI}b`, 1)).toBe('a');
    expect(truncate('', 5)).toBe('');
  });

  it.each([
    ['a lone high surrogate', 'Eve\ud800', 'Eve�'],
    ['a lone low surrogate', '\udc00Eve', '�Eve'],
    ['a reversed pair', 'a\udc00\ud800b', 'a��b'],
    ['a high surrogate before a space', 'a\ud83d b', 'a� b'],
  ])('a display name with %s yields a well-formed subject', (_label, displayName, expected) => {
    const { subject, text, html } = testNotice.render({ displayName });
    expect(nameIn(subject)).toBe(expected);
    for (const part of [subject, text, html]) {
      expect(part.isWellFormed()).toBe(true);
    }
  });

  it('a message with lone surrogates yields well-formed text and html', () => {
    const { text, html } = testNotice.render({ message: 'Pack \ud800light\udc00.' });
    expect(text).toContain('Pack �light�.');
    expect(html).toContain('Pack �light�.');
    expect(text.isWellFormed()).toBe(true);
    expect(html.isWellFormed()).toBe(true);
  });

  it('toWellFormed matches String.prototype.toWellFormed', () => {
    for (const value of [
      '',
      'ok',
      `${EMOJI}`,
      '\ud800',
      '\udc00',
      'a\ud800\ud800b',
      '\udc00\ud800',
    ]) {
      expect(toWellFormed(value)).toBe(value.toWellFormed());
    }
  });

  it.each([
    ['C1 NEL', 'Eve\u0085Bcc'],
    ['C1 CSI', 'Eve\u009b31mRed'],
    ['C1 range ends', 'Eve\u0080\u009fX'],
    ['C0 and DEL', 'Eve\u0000\u0007\u001b\u007fX'],
  ])('%s is stripped from single-line fields', (_label, displayName) => {
    const { subject } = testNotice.render({ displayName });
    expect(subject).not.toMatch(C0_C1_DEL);
    expect(toSingleLine(displayName)).not.toMatch(C0_C1_DEL);
    expect(toSingleLine(displayName).startsWith('Eve')).toBe(true);
  });

  it('keeps international characters and emoji intact', () => {
    const displayName = 'Zoë Ålesund 東京 محمد\u200cرضا 👩\u200d👩\u200d👧 🇯🇵';
    const out = testNotice.render({ displayName });
    expect(nameIn(out.subject)).toBe(displayName);
    expect(out.text).toContain(`Hi ${displayName},`);
    expect(out.html).toContain(`Hi ${displayName},`);
  });

  it('a hostile name renders to a subject the service accepts', async () => {
    const { subject, text, html } = testNotice.render({
      displayName: `${'a'.repeat(79)}${EMOJI}\u0085\ud800\r\nBcc: x@example.com`,
    });
    const { transport, requests } = requestTransport();
    const result = await sendEmail({ to: TO, subject, text, html }, { transport, env: baseEnv() });
    expect(result.ok).toBe(true);
    expect(requests[0].body.subject).toBe(subject);
  });
});

describe('response stream cleanup (AG-4)', () => {
  const SETTINGS = { apiKey: API_KEY, from: FROM, replyTo: null };
  const VALIDATED = { to: TO, subject: 's', text: 't' };

  // A body stream whose cancel() the test can observe. pull() runs only when
  // the adapter reads (highWaterMark 0).
  const trackedBody = ({ pull, cancel = () => {} }) => {
    const cancelled = vi.fn(cancel);
    const stream = new ReadableStream({ pull, cancel: cancelled }, { highWaterMark: 0 });
    return { stream, cancelled };
  };

  const manualBudget = () => {
    const budget = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);
    return budget;
  };

  let unhandled;
  const onUnhandled = (reason) => unhandled.push(reason);
  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it('a 2xx body that times out is cancelled, and the result is timeout', async () => {
    const budget = manualBudget();
    let reading;
    const started = new Promise((resolve) => {
      reading = resolve;
    });
    const { stream, cancelled } = trackedBody({
      pull() {
        reading();
        return new Promise(() => {});
      },
    });
    const transport = vi.fn(async () => new Response(stream, { status: 200 }));
    const pending = sendEmail(MESSAGE, { transport, env: baseEnv() });
    await started;
    expect(cancelled).not.toHaveBeenCalled();
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending).toEqual(failureOf('timeout', false, true, { status: 200 }));
    await settle();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  it('a 2xx body read that fails is cancelled, and the result is bad_response', async () => {
    const { stream, cancelled } = trackedBody({
      pull(controller) {
        controller.enqueue('not bytes');
      },
    });
    const transport = vi.fn(async () => new Response(stream, { status: 200 }));
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('bad_response', false, true, { status: 200 }));
    await settle();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  it.each([
    ['never settles', () => new Promise(() => {})],
    ['rejects', () => Promise.reject(new Error('cancel failed'))],
    [
      'throws',
      () => {
        throw new Error('cancel threw');
      },
    ],
  ])('a cancel that %s neither delays nor changes the result', async (_label, cancel) => {
    const budget = manualBudget();
    let reading;
    const started = new Promise((resolve) => {
      reading = resolve;
    });
    const { stream, cancelled } = trackedBody({
      pull() {
        reading();
        return new Promise(() => {});
      },
      cancel,
    });
    const pending = sendViaResend(SETTINGS, VALIDATED, {
      transport: async () => new Response(stream, { status: 200 }),
      timeoutMs: 5000,
    });
    await started;
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending).toEqual({
      result: failureOf('timeout', false, true, { status: 200 }),
      status: 200,
    });
    await settle();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  it('a response that arrives after the request timed out has its body released', async () => {
    const budget = manualBudget();
    const { stream, cancelled } = trackedBody({ pull() {} });
    let deliver;
    const transport = vi.fn(
      () =>
        new Promise((resolve) => {
          deliver = () => resolve(new Response(stream, { status: 200 }));
        })
    );
    const pending = sendEmail(MESSAGE, { transport, env: baseEnv() });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending).toEqual(failureOf('timeout', false, true));
    expect(cancelled).not.toHaveBeenCalled();
    deliver();
    await settle();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  it('a transport that rejects after the timeout causes no unhandled rejection', async () => {
    const budget = manualBudget();
    let fail;
    const transport = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new TypeError('late failure'));
        })
    );
    const pending = sendEmail(MESSAGE, { transport, env: baseEnv() });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending).toEqual(failureOf('timeout', false, true));
    fail();
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('a non-2xx body is cancelled without being read', async () => {
    const pull = vi.fn();
    const { stream, cancelled } = trackedBody({ pull });
    const result = await sendEmail(MESSAGE, {
      transport: async () => new Response(stream, { status: 503 }),
      env: baseEnv(),
    });
    expect(result).toEqual(failureOf('provider_unavailable', false, true, { status: 503 }));
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(pull).not.toHaveBeenCalled();
  });

  it('a successful multi-chunk body decodes like Response.text(), BOM and split UTF-8 included', async () => {
    const bytes = new TextEncoder().encode('\ufeff{"id":"café_😀"}');
    // Split inside the two-byte é and inside the four-byte emoji.
    const cuts = [0, 5, 12, 13, 18, 20, bytes.length];
    const chunks = cuts.slice(1).map((end, i) => bytes.slice(cuts[i], end));
    const { stream, cancelled } = trackedBody({
      pull(controller) {
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    });
    const result = await sendEmail(MESSAGE, {
      transport: async () => new Response(stream, { status: 200 }),
      env: baseEnv(),
    });
    expect(result).toEqual({ ok: true, accepted: true, id: 'café_😀' });
    expect(await new Response(bytes).json()).toEqual({ id: 'café_😀' });
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('a Response-like object without a stream body still works', async () => {
    const result = await sendEmail(MESSAGE, {
      transport: async () => ({ status: 200, body: null, text: async () => '{"id":"plain"}' }),
      env: baseEnv(),
    });
    expect(result).toEqual({ ok: true, accepted: true, id: 'plain' });
  });
});

describe('sender and reply-to mailbox syntax (AG-5)', () => {
  it.each([
    ['an atom directly before a quoted word', 'Wander"Wise" <a@example.com>'],
    ['an atom directly after a quoted word', '"Wise"Team <a@example.com>'],
    ['two adjacent quoted words', '"Wander""Wise" <a@example.com>'],
    ['a dot directly after a quoted word', '"J".Smith <a@example.com>'],
    ['a bidi override in the name', 'Wander\u202eWise <a@example.com>'],
    ['a bidi isolate in the name', 'Wander\u2066Wise\u2069 <a@example.com>'],
    ['a left-to-right mark in the name', 'WanderWise\u200e <a@example.com>'],
    ['an Arabic letter mark in the name', 'Wander\u061cWise <a@example.com>'],
    ['a bidi override in a quoted name', '"Wise\u202e" <a@example.com>'],
    ['a zero-width space in the name', 'Wander\u200bWise <a@example.com>'],
    ['a byte order mark in the name', '\ufeffWanderWise <a@example.com>'],
    ['a no-break space in the name', 'Wander\u00a0Wise <a@example.com>'],
    ['an ideographic space in the name', 'Wander\u3000Wise <a@example.com>'],
    ['a line separator in the name', 'Wander\u2028Wise <a@example.com>'],
    ['a paragraph separator in the name', 'Wander\u2029Wise <a@example.com>'],
    ['a lone surrogate in the name', 'Wise\ud800 <a@example.com>'],
    ['a zero-width joiner in the address', 'Wise <a\u200d@example.com>'],
    ['a bidi override in a bare address', 'a\u202e@example.com'],
    ['a bidi override in a quoted local part', '"a\u202eb"@example.com'],
  ])('EMAIL_FROM with %s is invalid_config', async (_label, from) => {
    const { transport } = requestTransport();
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv({ EMAIL_FROM: from }) });
    expect(result).toEqual(failureOf('invalid_config', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['accented Latin', 'Équipe Zoë <notify@example.com>'],
    ['CJK', '東京 旅行 <notify@example.com>'],
    ['Arabic', 'فريق السفر <notify@example.com>'],
    ['Persian with a zero-width non-joiner', 'محمد\u200cرضا <notify@example.com>'],
    ['Devanagari with combining marks', 'यात्रा टीम <notify@example.com>'],
    ['an emoji ZWJ sequence', '👩\u200d👩\u200d👧 Trips <notify@example.com>'],
    ['a quoted international name', '"Équipe, WanderWise" <notify@example.com>'],
    ['separated quoted and plain words', 'WanderWise "Trips" Team <notify@example.com>'],
  ])('EMAIL_FROM with a %s name is accepted and sent unchanged', async (_label, from) => {
    const { transport, requests } = requestTransport();
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv({ EMAIL_FROM: from }) });
    expect(result.ok).toBe(true);
    expect(requests[0].body.from).toBe(from);
  });

  it.each([
    ['a zero-width space', 'help@example.com\u200b'],
    ['a bidi override', 'he\u202elp@example.com'],
    ['a C1 control', 'help\u0085@example.com'],
    ['a no-break space', 'help@example.com\u00a0'],
  ])('EMAIL_REPLY_TO with %s is invalid_config', async (_label, replyTo) => {
    const { transport } = requestTransport();
    const result = await sendEmail(MESSAGE, {
      transport,
      env: baseEnv({ EMAIL_REPLY_TO: replyTo }),
    });
    expect(result).toEqual(failureOf('invalid_config', false, false));
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('NODE_ENV=test protection without VITEST (AG-6.2)', () => {
  // Removes VITEST and sets NODE_ENV in the real process environment for the
  // body of one test, then restores both exactly, including "was unset".
  const withProcessEnv = async (overrides, body) => {
    const saved = {};
    for (const key of Object.keys(overrides)) {
      saved[key] = Object.prototype.hasOwnProperty.call(process.env, key)
        ? process.env[key]
        : undefined;
    }
    try {
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      return await body();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  // Stands in for the real fetch. It never reaches the network.
  const stubFetch = () => {
    const fake = vi.fn(async () => new Response(JSON.stringify({ id: 'stub' }), { status: 200 }));
    vi.stubGlobal('fetch', fake);
    expect(globalThis.fetch).toBe(fake);
    return fake;
  };

  it('process NODE_ENV=test alone blocks a send without a transport', async () => {
    const fake = stubFetch();
    const before = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    const result = await withProcessEnv({ VITEST: undefined, NODE_ENV: 'test' }, async () => {
      expect(process.env.VITEST).toBeUndefined();
      return sendEmail(MESSAGE, { env: baseEnv({ NODE_ENV: 'production' }) });
    });
    expect(result).toEqual(failureOf('test_transport_required', false, false));
    expect(fake).not.toHaveBeenCalled();
    expect({ VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV }).toEqual(before);
  });

  it('an injected NODE_ENV=test alone blocks a send without a transport', async () => {
    const fake = stubFetch();
    const result = await withProcessEnv({ VITEST: undefined, NODE_ENV: 'development' }, async () =>
      sendEmail(MESSAGE, { env: baseEnv({ NODE_ENV: 'test' }) })
    );
    expect(result).toEqual(failureOf('test_transport_required', false, false));
    expect(fake).not.toHaveBeenCalled();
  });

  it('control: with neither marker the stubbed fetch is the one that would be used', async () => {
    const fake = stubFetch();
    const result = await withProcessEnv({ VITEST: undefined, NODE_ENV: 'development' }, async () =>
      sendEmail(MESSAGE, { env: baseEnv(), logger: { info() {}, warn() {} } })
    );
    expect(result).toEqual({ ok: true, accepted: true, id: 'stub' });
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it('restores the environment even when the body throws', async () => {
    const before = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    await expect(
      withProcessEnv({ VITEST: undefined, NODE_ENV: 'test' }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect({ VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV }).toEqual(before);
  });
});

describe('smoke failures and CLI dry run (AG-6.4)', () => {
  const SMOKE_TO = 'smoke-inbox@example.com';
  const smokeEnv = (overrides = {}) =>
    baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: SMOKE_TO, EMAIL_SMOKE_TO: SMOKE_TO, ...overrides });

  it.each([
    ['timeout', failureOf('timeout', false, true)],
    ['network_error', failureOf('network_error', false, true)],
    ['bad_response', failureOf('bad_response', false, true, { status: 200 })],
    ['auth_failed', failureOf('auth_failed', false, false, { status: 401 })],
    ['rate_limited', failureOf('rate_limited', true, false, { status: 429, retryAfterSeconds: 5 })],
    ['logged', { ok: true, accepted: false, mode: 'log' }],
  ])('a send that ends in %s exits 1 and prints only the code', async (code, sendResult) => {
    const send = vi.fn(async () => sendResult);
    const lines = [];
    const exitCode = await smoke.run({
      argv: ['--send'],
      env: smokeEnv(),
      send,
      write: (line) => lines.push(line),
    });
    expect(exitCode).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([`{"code":"${code}","accepted":false,"id":null}`]);
  });

  it('a real-service failure through a controlled transport exits 1', async () => {
    const { transport } = requestTransport(503, { message: 'down' });
    const send = (message, options) => sendEmail(message, { ...options, transport });
    const lines = [];
    const exitCode = await smoke.run({
      argv: ['--send'],
      env: smokeEnv(),
      send,
      write: (line) => lines.push(line),
    });
    expect(exitCode).toBe(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['{"code":"provider_unavailable","accepted":false,"id":null}']);
  });

  // The real entrypoint, run as a child process. Isolation: an empty temporary
  // working directory (so dotenv finds no .env), an environment built from
  // scratch (nothing inherited but PATH) and no --send, so no request is
  // possible.
  const SCRIPT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../scripts/email-smoke.js'
  );
  const runCli = (env) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'email-smoke-'));
    try {
      return spawnSync(process.execPath, [SCRIPT], {
        cwd,
        env: { PATH: process.env.PATH, ...env },
        encoding: 'utf8',
        timeout: 20_000,
      });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  };
  const cliEnv = (overrides = {}) => {
    const env = { ...smokeEnv(overrides) };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    return env;
  };

  it.each([
    ['valid synthetic config', 0, 'ready', cliEnv()],
    ['delivery unset', 1, 'not_configured', cliEnv({ EMAIL_DELIVERY: undefined })],
    ['a DEL in the API key', 1, 'invalid_config', cliEnv({ RESEND_API_KEY: 're_\u007fx' })],
    [
      'a malformed allowlist entry',
      1,
      'invalid_config',
      cliEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: `${SMOKE_TO},<x@example.com>` }),
    ],
    [
      'a bracketed EMAIL_SMOKE_TO',
      1,
      'invalid_config',
      cliEnv({ EMAIL_SMOKE_TO: `<${SMOKE_TO}>` }),
    ],
    [
      'an unlisted EMAIL_SMOKE_TO',
      1,
      'recipient_not_allowed',
      cliEnv({ EMAIL_SMOKE_TO: 'other@example.com' }),
    ],
  ])('the CLI dry run with %s exits %i with %s', (_label, status, code, env) => {
    const child = runCli(env);
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(status);
    expect(child.stderr).toBe('');
    expect(child.stdout).toBe(`{"code":"${code}","accepted":false,"id":null}\n`);
  });
});

describe('layout rendering (AG-6.7)', () => {
  const PARTS = {
    title: 'Title & <t>',
    heading: 'Heading "h"',
    paragraphs: ["First 'p' <b>bold</b>", 'Line one\nLine two\r\nLine three'],
    footer: 'Footer <f> & more',
  };

  it('escapes every part and keeps the WanderWise shell', () => {
    const { html } = renderLayout(PARTS);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<title>Title &amp; &lt;t&gt;</title>');
    expect(html).toContain('>Heading &quot;h&quot;</h1>');
    expect(html).toContain('>First &#39;p&#39; &lt;b&gt;bold&lt;/b&gt;</p>');
    expect(html).toContain('>Line one<br>Line two<br>Line three</p>');
    expect(html).toContain('>Footer &lt;f&gt; &amp; more</td>');
    expect(html).toContain('data-layout="wanderwise"');
    expect(html).not.toContain('<b>');
    expect(html.match(/<p /g)).toHaveLength(2);
  });

  it('builds the matching plain-text part', () => {
    const { text } = renderLayout(PARTS);
    expect(text).toBe(
      [
        'WanderWise',
        '',
        'Heading "h"',
        '',
        "First 'p' <b>bold</b>",
        '',
        'Line one\nLine two\r\nLine three',
        '',
        '--',
        'Footer <f> & more',
        '',
      ].join('\n')
    );
  });

  it('makes every part well-formed in both bodies', () => {
    const { html, text } = renderLayout({
      title: 't\ud800',
      heading: 'h\udc00',
      paragraphs: ['p\ud800'],
      footer: 'f\udfff',
    });
    expect(html.isWellFormed()).toBe(true);
    expect(text.isWellFormed()).toBe(true);
    expect(html).toContain('<title>t�</title>');
    expect(text).toContain('h�');
    expect(text).toContain('p�');
    expect(text).toContain('f�');
  });

  it('keeps emoji and international text unchanged', () => {
    const { html, text } = renderLayout({
      title: 'Zoë 😀',
      heading: '東京',
      paragraphs: ['👩\u200d👩\u200d👧'],
      footer: 'محمد\u200cرضا',
    });
    for (const value of ['Zoë 😀', '東京', '👩\u200d👩\u200d👧', 'محمد\u200cرضا']) {
      expect(html).toContain(value);
    }
    expect(text).toContain('東京');
  });
});

// ---------------------------------------------------------------------------
// WW-02B.2 prerequisite 1 (REQ-1, AC-1): well-formed Unicode everywhere and
// no control or explicit bidi characters in the subject.
// ---------------------------------------------------------------------------
describe('subject and body Unicode rules (WW-02B.2 REQ-1)', () => {
  const expectInvalid = async (overrides) => {
    const transport = respond(200);
    const result = await sendEmail({ ...MESSAGE, ...overrides }, { transport, env: baseEnv() });
    expect(result).toEqual(failureOf('invalid_message', false, false));
    expect(transport).not.toHaveBeenCalled();
  };

  it.each([
    ['subject', { subject: 'Hello \ud800 there' }],
    ['subject (low surrogate)', { subject: 'Hello \udc00' }],
    ['text', { text: 'Body \udfff end' }],
    ['html', { html: '<p>\ud83d</p>' }],
  ])('a lone surrogate in the %s is invalid_message with no transport call', async (_l, o) => {
    await expectInvalid(o);
  });

  it.each([
    ['NUL', '\u0000'],
    ['TAB', '\t'],
    ['CR', '\r'],
    ['LF', '\n'],
    ['ESC', '\u001b'],
    ['U+001F', '\u001f'],
    ['DEL', '\u007f'],
    ['U+0080', '\u0080'],
    ['NEL', '\u0085'],
    ['CSI', '\u009b'],
    ['U+009F', '\u009f'],
    ['LRE', '‪'],
    ['RLE', '‫'],
    ['PDF', '‬'],
    ['LRO', '‭'],
    ['RLO', '‮'],
    ['LRI', '⁦'],
    ['RLI', '⁧'],
    ['FSI', '⁨'],
    ['PDI', '⁩'],
  ])('a subject containing %s is invalid_message with no transport call', async (_l, ch) => {
    await expectInvalid({ subject: `Trip ${ch}update` });
  });

  it.each([
    ['Arabic', 'رحلتك إلى مراكش'],
    ['Hebrew', 'הטיול שלך לירושלים'],
    ['LRM and RLM', 'Trip ‎שלום‏ update'],
    ['ALM', 'رحلة؜ 2026'],
    ['combining marks', 'Zoë café यात्रा'],
    ['a ZWJ emoji sequence', 'Family 👩‍👩‍👧 trip'],
    ['ZWNJ', 'محمد‌رضا'],
    ['CJK', '東京への旅行'],
  ])('accepts a subject and bodies with %s', async (_label, value) => {
    const transport = respond(200, { id: 'msg_unicode' });
    const message = { ...MESSAGE, subject: value, text: value, html: `<p>${value}</p>` };
    const result = await sendEmail(message, { transport, env: baseEnv() });
    expect(result).toEqual({ ok: true, accepted: true, id: 'msg_unicode' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(transport.mock.calls[0][1].body).subject).toBe(value);
  });

  it('accepts text and html bodies with CR, LF and tab', async () => {
    const transport = respond(200, { id: 'msg_breaks' });
    const message = {
      ...MESSAGE,
      text: 'Line one\r\nLine two\nLine\tthree\rfour',
      html: '<p>one</p>\r\n<p>\ttwo</p>\n',
    };
    const result = await sendEmail(message, { transport, env: baseEnv() });
    expect(result.ok).toBe(true);
    const body = JSON.parse(transport.mock.calls[0][1].body);
    expect(body.text).toBe(message.text);
    expect(body.html).toBe(message.html);
  });

  it('the source spells the subject rule with escapes, not literal controls', () => {
    const source = fs.readFileSync(
      path.join(ISOLATION_SERVER_DIR, 'email', 'emailService.js'),
      'utf8'
    );
    expect(source).not.toMatch(/[‪-‮⁦-⁩]/);
  });
});

// ---------------------------------------------------------------------------
// WW-02B.2 prerequisite 2 (REQ-2, AC-2): no empty dot-separated components.
// ---------------------------------------------------------------------------
describe('empty address components (WW-02B.2 REQ-2)', () => {
  const BAD = [
    'a..b@example.test',
    '.a@example.test',
    'a.@example.test',
    'a@example..test',
    'a@.example.test',
  ];

  it.each(BAD)('%s as the message to is invalid_message', async (to) => {
    const transport = respond(200);
    // Checked before the allowlist, in development and in production.
    for (const NODE_ENV of ['development', 'production']) {
      const result = await sendEmail({ ...MESSAGE, to }, { transport, env: baseEnv({ NODE_ENV }) });
      expect(result).toEqual(failureOf('invalid_message', false, false));
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(BAD)('%s in EMAIL_FROM, bare, is invalid_config', async (addr) => {
    const transport = respond(200);
    const result = await sendEmail(MESSAGE, { transport, env: baseEnv({ EMAIL_FROM: addr }) });
    expect(result).toEqual(failureOf('invalid_config', false, false));
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(BAD)('%s in EMAIL_FROM, Name <addr>, is invalid_config', async (addr) => {
    const transport = respond(200);
    const env = baseEnv({ EMAIL_FROM: `WanderWise <${addr}>` });
    expect(await sendEmail(MESSAGE, { transport, env })).toEqual(
      failureOf('invalid_config', false, false)
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(['"wander team"@example..test', '"wander team"@.example.test', '"x"@example.test.'])(
    'a quoted local part with a bad domain (%s) is invalid_config',
    async (from) => {
      const transport = respond(200);
      const env = baseEnv({ EMAIL_FROM: from });
      expect(await sendEmail(MESSAGE, { transport, env })).toEqual(
        failureOf('invalid_config', false, false)
      );
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it.each(BAD)('%s as EMAIL_REPLY_TO is invalid_config', async (addr) => {
    const transport = respond(200);
    const env = baseEnv({ EMAIL_REPLY_TO: addr });
    expect(await sendEmail(MESSAGE, { transport, env })).toEqual(
      failureOf('invalid_config', false, false)
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(BAD)('%s as an allowlist entry is invalid_config', async (addr) => {
    expect(
      readEmailConfig(baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: `${TO},${addr}` }))
    ).toMatchObject({ ok: false, code: 'invalid_config' });
    const transport = respond(200);
    const env = baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: `${TO},${addr}` });
    expect(await sendEmail(MESSAGE, { transport, env })).toEqual(
      failureOf('invalid_config', false, false)
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(BAD)('%s as EMAIL_SMOKE_TO is invalid_config and never sends', async (addr) => {
    const env = baseEnv({ EMAIL_DEV_ALLOWED_RECIPIENTS: TO, EMAIL_SMOKE_TO: addr });
    expect(smoke.preflight(env)).toEqual({ ok: false, code: 'invalid_config' });
    const send = vi.fn();
    const exitCode = await smoke.run({ argv: ['--send'], env, send, write: () => {} });
    expect(exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('still accepts dotted, named and quoted addresses', async () => {
    const transport = respond(200, { id: 'msg_dots' });
    const env = baseEnv({
      EMAIL_FROM: 'Name <a.b@sub.example.test>',
      EMAIL_REPLY_TO: 'a.b@example.test',
      EMAIL_DEV_ALLOWED_RECIPIENTS: 'a.b@example.test',
    });
    const result = await sendEmail({ ...MESSAGE, to: 'a.b@example.test' }, { transport, env });
    expect(result).toEqual({ ok: true, accepted: true, id: 'msg_dots' });
    const quoted = baseEnv({ EMAIL_FROM: '"wander team"@example.test' });
    expect((await sendEmail(MESSAGE, { transport, env: quoted })).ok).toBe(true);
    expect(readEmailConfig(baseEnv({ EMAIL_FROM: 'a.b@example.test' })).ok).toBe(true);
  });

  it('registration and profile email modules are unchanged by this rule', () => {
    const { isValidEmail } = require('../modules/email.js');
    // The shared app-level check keeps its own rules (C-4).
    expect(typeof isValidEmail).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// WW-02B.2 layout action (REQ-12, AC-15).
// ---------------------------------------------------------------------------
describe('layout action (WW-02B.2 REQ-12)', () => {
  const PARTS = {
    title: 'Title & <t>',
    heading: 'Heading "h"',
    paragraphs: ["First 'p' <b>bold</b>", 'Line one\nLine two\r\nLine three'],
    footer: 'Footer <f> & more',
  };
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

  it('output without action is byte-for-byte the WW-02B.1 output', () => {
    // Digests of the pre-WW-02B.2 layout.js output (base commit 9fdd627).
    expect(digest(renderLayout(PARTS))).toBe(
      '1bf6d491accd6f153554ed0aa1dbe4b171e78987a9a3b8e0b3f70b3f6e93f290'
    );
    expect(digest(testNotice.render({ displayName: 'Robin', message: 'Pack light.' }))).toBe(
      'e473a3a753abefd10e6ab6ee857208018429e167d779234336f7a4a283288a95'
    );
    expect(digest(testNotice.render())).toBe(
      '6b5c67577085245ad9309bfafa6076f8af30f949f0a5d545265733182fdbc94e'
    );
    expect(renderLayout({ ...PARTS, action: undefined })).toEqual(renderLayout(PARTS));
  });

  it('renders an http(s) action as an escaped link and on its own text line', () => {
    const url = 'https://app.example.test/verify-email#token=a&b="c"<d>';
    const { html, text } = renderLayout({ ...PARTS, action: { label: 'Go <now>', url } });
    expect(html).toContain(
      'href="https://app.example.test/verify-email#token=a&amp;b=&quot;c&quot;&lt;d&gt;"'
    );
    expect(html).toContain('>Go &lt;now&gt;</a>');
    expect(html).not.toContain('"c"<d>');
    expect(text.split('\n')).toContain(url);
    expect(text).toContain('Go <now>:');
    const plain = renderLayout({
      ...PARTS,
      action: { label: 'Open', url: 'http://localhost:5173/x' },
    });
    expect(plain.text.split('\n')).toContain('http://localhost:5173/x');
  });

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,hi'],
    ['relative', '/verify-email'],
    ['protocol-relative', '//evil.example.test/x'],
    ['a space', 'https://app.example.test/a b'],
    ['a newline', 'https://app.example.test/a\nb'],
    ['non-ASCII', 'https://app.example.test/é'],
    ['not a string', 42],
  ])('refuses an action url with %s', (_label, url) => {
    expect(() => renderLayout({ ...PARTS, action: { label: 'Go', url } })).toThrow(TypeError);
  });

  it('refuses an action without a label', () => {
    expect(() =>
      renderLayout({ ...PARTS, action: { label: '', url: 'https://app.example.test' } })
    ).toThrow(TypeError);
  });
});
