import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Route-level tests. The real routers are mounted on a bare Express app with a
// fake passport middleware; pool.query and encryptLib.comparePassword are
// replaced with spies on the shared module instances. No database connection
// is opened and server/server.js is never loaded.

const require = createRequire(import.meta.url);
const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../modules/pool.js');
const encryptLib = require('../modules/encryption.js');
const { passwordAttemptLimiter } = require('../modules/password-attempts.js');
const userRouter = require('../routes/user.router.js');
const collaboratorsRouter = require('../routes/collaborators.router.js');

const testConsole = globalThis.console;

const CORRECT_PASSWORD = 'correct horse battery staple';
const WRONG_PASSWORD = 'not the password';
const STORED_HASH = '$2a$10$fakehashusedonlybythesetestsxxxxxxxxxxxxxxxxxxxxxxxxx';

const PROFILE_KEYS = ['id', 'username', 'first_name', 'last_name', 'email', 'email_verified'];
const SESSION_USER_KEYS = [
  'id',
  'username',
  'first_name',
  'last_name',
  'email',
  'email_verified',
  'admin',
];

const longAddress = `${'a'.repeat(64)}@${'b'.repeat(186)}.com`; // 255 characters
const INVALID_EMAILS = [
  'a',
  'a@b',
  'a b@c.com',
  'a@@b.com',
  '@b.com',
  'a@.com',
  'a@b.com.',
  longAddress,
];

const USER_A = { id: 1, username: 'ana', admin: false };
const USER_B = { id: 2, username: 'bo', admin: false };

// Fake "user" table rows, including columns that must never be returned.
const rowsById = new Map();
const seedRows = () => {
  rowsById.clear();
  for (const user of [USER_A, USER_B]) {
    rowsById.set(user.id, {
      id: user.id,
      username: user.username,
      password: STORED_HASH,
      first_name: null,
      last_name: null,
      email: null,
      email_verified_at: null,
      admin: user.admin,
      date_created: '2024-01-01T00:00:00.000Z',
    });
  }
};

// Whitespace-normalized SQL, so tests can compare whole statements.
const flatSql = (text) => text.replace(/\s+/g, ' ').trim();

// The exact statements the profile routes must send. The fake database only
// recognizes these, so a change to any clause (including the WHERE predicate)
// makes the route fail instead of silently passing.
const PASSWORD_SELECT_SQL = 'SELECT password FROM "user" WHERE id = $1';
const PROFILE_SELECT_SQL =
  'SELECT id, username, first_name, last_name, email, email_verified_at FROM "user" WHERE id = $1';
const NAME_UPDATE_SQL =
  'UPDATE "user" SET first_name = $2, last_name = $3 WHERE id = $1 RETURNING id';
const EMAIL_UPDATE_SQL =
  'UPDATE "user" SET email = $2::varchar, email_verified_at = CASE WHEN email IS NOT DISTINCT FROM $2::varchar ' +
  'THEN email_verified_at ELSE NULL END WHERE id = $1 ' +
  'RETURNING id, username, first_name, last_name, email, email_verified_at';

const isPasswordSelect = (text) => /^SELECT password FROM "user"/.test(flatSql(text));
const isProfileSelect = (text) =>
  /^SELECT id, username, first_name, last_name, email, email_verified_at FROM "user"/.test(
    flatSql(text)
  );
const isNameUpdate = (text) =>
  /^UPDATE "user" SET first_name = \$2, last_name = \$3/.test(flatSql(text));
const isEmailUpdate = (text) => /^UPDATE "user" SET email = \$2/.test(flatSql(text));

// Rows the fake database's WHERE clause selects. Only the exact statements
// above are understood, and they all filter by "id = $1" (params[0]).
const unknownSql = (text) => {
  throw new Error(`Fake database does not understand: ${flatSql(text)}`);
};
const rowsWhereIdIsFirstParam = (text, expectedSql, params) => {
  if (flatSql(text) !== expectedSql) {
    unknownSql(text);
  }
  const row = rowsById.get(params[0]);
  return row ? [row] : [];
};
const isUsernameCheck = (text) => /FROM "user" WHERE username = \$1/.test(text);
const isInsert = (text) => /^\s*INSERT INTO "user"/.test(text);

// Default fake database behaviour.
const defaultHandler = (text, params) => {
  if (isPasswordSelect(text)) {
    const rows = rowsWhereIdIsFirstParam(text, PASSWORD_SELECT_SQL, params);
    return { rows: rows.map((row) => ({ password: row.password })) };
  }
  if (isProfileSelect(text)) {
    const rows = rowsWhereIdIsFirstParam(text, PROFILE_SELECT_SQL, params);
    return { rows: rows.map((row) => ({ ...row })) };
  }
  if (isNameUpdate(text)) {
    const rows = rowsWhereIdIsFirstParam(text, NAME_UPDATE_SQL, params);
    for (const row of rows) {
      row.first_name = params[1];
      row.last_name = params[2];
    }
    return { rows: rows.map((row) => ({ id: row.id })) };
  }
  if (isEmailUpdate(text)) {
    const rows = rowsWhereIdIsFirstParam(text, EMAIL_UPDATE_SQL, params);
    for (const row of rows) {
      if (row.email !== params[1]) {
        row.email_verified_at = null;
      }
      row.email = params[1];
    }
    return { rows: rows.map((row) => ({ ...row })) };
  }
  if (isUsernameCheck(text)) {
    const match = [...rowsById.values()].find((row) => row.username === params[0]);
    return { rows: match ? [{ id: match.id }] : [] };
  }
  if (isInsert(text)) {
    return { rows: [{ id: 100 }] };
  }
  return unknownSql(text);
};

let currentUser = null;
let queryHandler = defaultHandler;
const sqlLog = [];
const logoutSpy = vi.fn();
let querySpy;
let compareSpy;
let logSpies = [];

const app = express();
app.use(express.json());
// Stands in for passport: sets req.isAuthenticated, req.user and req.logout.
app.use((req, res, next) => {
  req.isAuthenticated = () => currentUser !== null;
  req.user = currentUser ? { ...currentUser } : undefined;
  req.logout = (callback) => {
    logoutSpy();
    if (callback) callback();
  };
  next();
});
app.use('/api/user', userRouter);
app.use('/api/collaborators', collaboratorsRouter);

let server;
let baseUrl;

beforeAll(async () => {
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seedRows();
  currentUser = { ...USER_A };
  queryHandler = defaultHandler;
  passwordAttemptLimiter.reset();
  passwordAttemptLimiter.setClock();
  logoutSpy.mockClear();

  querySpy = vi.spyOn(pool, 'query').mockImplementation(async (text, params) => {
    sqlLog.push(text);
    return queryHandler(text, params);
  });
  compareSpy = vi
    .spyOn(encryptLib, 'comparePassword')
    .mockImplementation(
      (candidate, hash) => candidate === CORRECT_PASSWORD && hash === STORED_HASH
    );
  logSpies = ['log', 'error', 'warn', 'info'].map((method) => vi.spyOn(testConsole, method));
});

afterEach(() => {
  vi.restoreAllMocks();
  passwordAttemptLimiter.reset();
  passwordAttemptLimiter.setClock();
});

const api = (method, url, body, expectedAccount = currentUser?.id) => {
  const init = { method, headers: {} };
  if (method === 'PUT' && expectedAccount != null) {
    init.headers['X-Expected-User-Id'] = String(expectedAccount);
  }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return globalThis.fetch(`${baseUrl}${url}`, init);
};

const callJson = async (method, url, body, expectedAccount) => {
  const res = await api(method, url, body, expectedAccount);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, headers: res.headers };
};

const callsMatching = (predicate) => querySpy.mock.calls.filter(([text]) => predicate(text));
const updateCalls = () => callsMatching((text) => /^\s*UPDATE/i.test(text));
const passwordSelectCalls = () => callsMatching(isPasswordSelect);
const insertCalls = () => callsMatching(isInsert);
const loggedText = () =>
  logSpies
    .flatMap((spy) => spy.mock.calls)
    .map((args) => args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))))
    .flat()
    .join('\n');

const changeEmail = (email, currentPassword = CORRECT_PASSWORD) =>
  callJson('PUT', '/api/user/profile/email', { email, currentPassword });

describe('authentication (AC-1)', () => {
  it('returns 401 for every profile route without a logged-in user and never queries', async () => {
    currentUser = null;

    const get = await api('GET', '/api/user/profile');
    const putName = await api('PUT', '/api/user/profile', { first_name: 'A', last_name: 'B' });
    const putEmail = await api('PUT', '/api/user/profile/email', {
      email: 'a@b.com',
      currentPassword: CORRECT_PASSWORD,
    });

    expect(get.status).toBe(401);
    expect(putName.status).toBe(401);
    expect(putEmail.status).toBe(401);
    expect(querySpy).not.toHaveBeenCalled();
    expect(compareSpy).not.toHaveBeenCalled();
  });
});

describe('GET /api/user/profile (AC-2)', () => {
  it('returns only the allowlisted fields for req.user.id', async () => {
    rowsById.get(1).email = 'ana@example.com';

    const { status, body } = await callJson('GET', '/api/user/profile?id=2&user_id=2');

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(PROFILE_KEYS);
    expect(body).toEqual({
      id: 1,
      username: 'ana',
      first_name: null,
      last_name: null,
      email: 'ana@example.com',
      email_verified: false,
    });

    const selects = callsMatching(isProfileSelect);
    expect(selects).toHaveLength(1);
    expect(selects[0][1]).toEqual([1]);
    expect(querySpy).toHaveBeenCalledTimes(1);
  });

  it('reports email_verified true only when email_verified_at is set', async () => {
    rowsById.get(1).email = 'ana@example.com';
    rowsById.get(1).email_verified_at = '2026-01-01T00:00:00.000Z';

    const { body } = await callJson('GET', '/api/user/profile');
    expect(body.email_verified).toBe(true);
    expect(body).not.toHaveProperty('email_verified_at');
    expect(body).not.toHaveProperty('password');
  });
});

describe('shared browser session preconditions', () => {
  it.each([
    ['/api/user/profile', { first_name: 'Draft from A', last_name: null }],
    ['/api/user/profile/email', { email: 'draft@example.test', currentPassword: CORRECT_PASSWORD }],
  ])('rejects missing and stale identity before doing work on %s', async (url, body) => {
    const displayed = (await callJson('GET', '/api/user/profile')).body;
    currentUser = { ...USER_B }; // Another tab logged into B using the shared session cookie.
    querySpy.mockClear();
    for (const [expected, status, code] of [
      [null, 428, 'ACCOUNT_REQUIRED'],
      [displayed.id, 412, 'ACCOUNT_CHANGED'],
    ]) {
      const result = await callJson('PUT', url, { ...body, id: USER_B.id }, expected);
      expect(result.status).toBe(status);
      expect(result.body.code).toBe(code);
    }
    expect(querySpy).not.toHaveBeenCalled();
    expect(compareSpy).not.toHaveBeenCalled();
    expect(passwordAttemptLimiter.size()).toBe(0);
    expect(rowsById.get(USER_B.id)).toMatchObject({ first_name: null, email: null });
    // A refreshed tab may save, but even a body naming A must only update B.
    const accepted = await callJson('PUT', url, { ...body, id: USER_A.id }, USER_B.id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.id).toBe(USER_B.id);
    expect(updateCalls()[0][1][0]).toBe(USER_B.id);
    expect(rowsById.get(USER_A.id)).toMatchObject({ first_name: null, email: null });
  });
});

describe('PUT /api/user/profile (AC-3, AC-4)', () => {
  it('trims names, stores empty as NULL and ignores other fields', async () => {
    const { status, body } = await callJson('PUT', '/api/user/profile', {
      first_name: '  Ana ',
      last_name: '',
      id: 999,
      email: 'x@y.com',
    });

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(PROFILE_KEYS);
    expect(body).toMatchObject({ id: 1, first_name: 'Ana', last_name: null, email: null });

    const updates = updateCalls();
    expect(updates).toHaveLength(1);
    const [sql, params] = updates[0];
    expect(flatSql(sql)).toBe(NAME_UPDATE_SQL);
    expect(params).toEqual([1, 'Ana', null]);
    expect(sql).not.toMatch(/email/i);
    expect(sql).not.toMatch(/email_verified_at/i);
    expect(compareSpy).not.toHaveBeenCalled();
    expect(passwordSelectCalls()).toHaveLength(0);
  });

  it('ignores id, user_id, username, email_verified_at, admin and password in the body', async () => {
    const { status } = await callJson('PUT', '/api/user/profile', {
      first_name: 'Ana',
      last_name: 'Lee',
      id: 2,
      user_id: 2,
      username: 'hacker',
      email: 'other@example.com',
      email_verified_at: '2026-01-01',
      admin: true,
      password: 'new-password',
    });

    expect(status).toBe(200);
    const [sql, params] = updateCalls()[0];
    expect(flatSql(sql)).toBe(NAME_UPDATE_SQL);
    expect(params).toEqual([1, 'Ana', 'Lee']);
    expect(sql).not.toMatch(/username|admin|password|email/i);
    expect(rowsById.get(1)).toMatchObject({ first_name: 'Ana', last_name: 'Lee' });
    expect(rowsById.get(2).first_name).toBeNull();
    expect(rowsById.get(2).last_name).toBeNull();
  });

  it('accepts null names and names of exactly 255 characters', async () => {
    const name = 'x'.repeat(255);
    const { status } = await callJson('PUT', '/api/user/profile', {
      first_name: null,
      last_name: `  ${name}  `,
    });
    expect(status).toBe(200);
    expect(updateCalls()[0][1]).toEqual([1, null, name]);
  });

  it('counts name length in characters, as PostgreSQL does', async () => {
    // 255 supplementary characters: 255 characters, 510 UTF-16 code units.
    const name = '\u{1F600}'.repeat(255);
    expect(name).toHaveLength(510);
    const ok = await callJson('PUT', '/api/user/profile', { first_name: name, last_name: null });
    expect(ok.status).toBe(200);
    expect(updateCalls()[0][1]).toEqual([1, name, null]);

    const tooLong = await callJson('PUT', '/api/user/profile', {
      first_name: '\u{1F600}'.repeat(256),
      last_name: null,
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('INVALID_NAME');
    expect(updateCalls()).toHaveLength(1);
  });

  it.each([
    ['number', { first_name: 5, last_name: 'Lee' }],
    ['object', { first_name: 'Ana', last_name: {} }],
    ['array', { first_name: ['Ana'], last_name: 'Lee' }],
    ['boolean', { first_name: true, last_name: 'Lee' }],
    ['too long', { first_name: 'a'.repeat(256), last_name: 'Lee' }],
    ['too long last name', { first_name: 'Ana', last_name: 'b'.repeat(256) }],
  ])('rejects a %s name with 400 INVALID_NAME and no UPDATE', async (_label, payload) => {
    const { status, body } = await callJson('PUT', '/api/user/profile', payload);
    expect(status).toBe(400);
    expect(body.code).toBe('INVALID_NAME');
    expect(updateCalls()).toHaveLength(0);
  });
});

describe('PUT /api/user/profile/email (AC-5 to AC-11)', () => {
  it('adds a normalized email to an account with no email (AC-5)', async () => {
    const { status, body } = await changeEmail('  New@Example.COM ');

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(PROFILE_KEYS);
    expect(body.email).toBe('new@example.com');
    expect(body.email_verified).toBe(false);

    const updates = updateCalls();
    expect(updates).toHaveLength(1);
    const [sql, params] = updates[0];
    expect(params).toEqual([1, 'new@example.com']);
    const flat = flatSql(sql);
    expect(flat).toBe(EMAIL_UPDATE_SQL);
    expect(flat).toMatch(/WHERE id = \$1 RETURNING/);
    expect(flat).toMatch(
      /email_verified_at = CASE WHEN email IS NOT DISTINCT FROM \$2::varchar THEN email_verified_at ELSE NULL END/
    );
    // $2 appears twice. Untyped, PostgreSQL infers varchar for the SET and text
    // for the comparison and rejects the statement with 42P08, which a fake
    // pool cannot detect. Every use must carry the same explicit cast.
    const uses = flat.match(/\$2(::\w+)?/g);
    expect(uses).toEqual(['$2::varchar', '$2::varchar']);
    expect(flat).toMatch(/RETURNING id, username, first_name, last_name, email, email_verified_at/);
    expect(flatSql(passwordSelectCalls()[0][0])).toBe(PASSWORD_SELECT_SQL);
    expect(passwordSelectCalls()[0][1]).toEqual([1]);
    expect(rowsById.get(2).email).toBeNull();
  });

  it('changes an existing email and reports it unverified (AC-6)', async () => {
    const row = rowsById.get(1);
    row.email = 'old@example.com';
    row.email_verified_at = '2026-01-01T00:00:00.000Z';

    const { status, body } = await changeEmail('Changed@Example.com');

    expect(status).toBe(200);
    expect(updateCalls()[0][1]).toEqual([1, 'changed@example.com']);
    expect(body.email).toBe('changed@example.com');
    expect(body.email_verified).toBe(false);
  });

  it.each([
    ['null', null],
    ['empty', ''],
    ['whitespace', '   '],
  ])('removes the email when it is %s (AC-7)', async (_label, value) => {
    rowsById.get(1).email = 'old@example.com';

    const { status, body } = await changeEmail(value);

    expect(status).toBe(200);
    expect(updateCalls()[0][1]).toEqual([1, null]);
    expect(body.email).toBeNull();
    expect(body.email_verified).toBe(false);
  });

  it('rejects invalid emails with 400 and does not count them as attempts (AC-8)', async () => {
    for (const value of [...INVALID_EMAILS, 42, undefined]) {
      const { status, body } = await callJson('PUT', '/api/user/profile/email', {
        email: value,
        currentPassword: WRONG_PASSWORD,
      });
      expect(status).toBe(400);
      expect(body.code).toBe('INVALID_EMAIL');
    }

    expect(updateCalls()).toHaveLength(0);
    expect(passwordSelectCalls()).toHaveLength(0);
    expect(compareSpy).not.toHaveBeenCalled();
    expect(passwordAttemptLimiter.size()).toBe(0);

    // More than 5 invalid requests were sent; a valid one is still allowed.
    const { status } = await changeEmail('valid@example.com');
    expect(status).toBe(200);
  });

  it('requires the current password (AC-9)', async () => {
    for (const body of [
      { email: 'a@example.com' },
      { email: 'a@example.com', currentPassword: 123 },
      { email: 'a@example.com', currentPassword: null },
      // Missing or not a string takes precedence over an invalid email.
      { email: 'not-an-email', currentPassword: undefined },
    ]) {
      const res = await callJson('PUT', '/api/user/profile/email', body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CURRENT_PASSWORD_REQUIRED');
    }
    expect(querySpy).not.toHaveBeenCalled();
    expect(passwordAttemptLimiter.size()).toBe(0);
  });

  it('treats an empty string as a supplied, wrong password that is counted (REQ-7)', async () => {
    const { status, body } = await changeEmail('new@example.com', '');

    expect(status).toBe(403);
    expect(body.code).toBe('INVALID_PASSWORD');
    expect(compareSpy).toHaveBeenCalledWith('', STORED_HASH);
    expect(passwordSelectCalls()).toHaveLength(1);
    expect(updateCalls()).toHaveLength(0);
    expect(passwordAttemptLimiter.size()).toBe(1);

    // An empty password with an invalid email is an email error, like any string.
    const invalid = await changeEmail('not-an-email', '');
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('INVALID_EMAIL');
  });

  it('returns 403 for a wrong password without updating or logging out (AC-9)', async () => {
    const { status, body } = await changeEmail('new@example.com', WRONG_PASSWORD);

    expect(status).toBe(403);
    expect(body.code).toBe('INVALID_PASSWORD');
    expect(updateCalls()).toHaveLength(0);
    expect(compareSpy).toHaveBeenCalledTimes(1);
    expect(compareSpy).toHaveBeenCalledWith(WRONG_PASSWORD, STORED_HASH);
    expect(logoutSpy).not.toHaveBeenCalled();

    // The session is still usable.
    const profile = await callJson('GET', '/api/user/profile');
    expect(profile.status).toBe(200);
  });

  it('limits wrong passwords per user and window (AC-10)', async () => {
    let now = 10_000_000;
    passwordAttemptLimiter.setClock(() => now);

    for (let i = 0; i < 5; i += 1) {
      const { status } = await changeEmail('new@example.com', WRONG_PASSWORD);
      expect(status).toBe(403);
    }
    expect(passwordSelectCalls()).toHaveLength(5);

    // 6th request, even with the correct password, is refused before the hash is read.
    const refused = await changeEmail('new@example.com', CORRECT_PASSWORD);
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('TOO_MANY_ATTEMPTS');
    expect(refused.headers.get('retry-after')).toBe(String(15 * 60));
    expect(passwordSelectCalls()).toHaveLength(5);
    expect(compareSpy).toHaveBeenCalledTimes(5);
    expect(updateCalls()).toHaveLength(0);

    // User B is not affected.
    currentUser = { ...USER_B };
    const other = await changeEmail('bo@example.com', CORRECT_PASSWORD);
    expect(other.status).toBe(200);

    // After the window, user A can try again.
    currentUser = { ...USER_A };
    now += 15 * 60 * 1000;
    expect((await changeEmail('new@example.com', WRONG_PASSWORD)).status).toBe(403);

    // A correct password resets the count.
    expect((await changeEmail('new@example.com', CORRECT_PASSWORD)).status).toBe(200);
    for (let i = 0; i < 5; i += 1) {
      const { status } = await changeEmail('again@example.com', WRONG_PASSWORD);
      expect(status).toBe(403);
    }
    expect((await changeEmail('again@example.com', WRONG_PASSWORD)).status).toBe(429);
  });

  it('maps a unique violation on user_email_lower_unique to 409 without logging the email (AC-11)', async () => {
    const detail = 'Key (lower(email::text))=(taken@example.com) already exists.';
    queryHandler = (text, params) => {
      if (isEmailUpdate(text)) {
        const err = new Error(
          'duplicate key value violates unique constraint "user_email_lower_unique"'
        );
        err.code = '23505';
        err.constraint = 'user_email_lower_unique';
        err.detail = detail;
        throw err;
      }
      return defaultHandler(text, params);
    };

    const { status, body } = await changeEmail('Taken@Example.com');

    expect(status).toBe(409);
    expect(body.code).toBe('EMAIL_TAKEN');
    expect(JSON.stringify(body)).not.toMatch(/taken@example\.com/i);

    const logs = loggedText();
    expect(logs).toContain('23505');
    expect(logs).toContain('user_email_lower_unique');
    expect(logs).not.toMatch(/taken@example\.com/i);
    expect(logs).not.toContain(detail);
    expect(logs).not.toContain('Key (');
    expect(logs).not.toContain(CORRECT_PASSWORD);
    expect(logs).not.toContain(STORED_HASH);
  });

  it.each([
    ['an unrecognized constraint', 'some_other_unique'],
    ['an inherited property name (toString)', 'toString'],
    ['an inherited property name (constructor)', 'constructor'],
    ['an inherited property name (__proto__)', '__proto__'],
    ['an inherited property name (hasOwnProperty)', 'hasOwnProperty'],
    ['a missing constraint', undefined],
  ])('returns 500, not 409, for a 23505 on %s', async (_label, constraint) => {
    queryHandler = (text, params) => {
      if (isEmailUpdate(text)) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        err.constraint = constraint;
        throw err;
      }
      return defaultHandler(text, params);
    };

    const { status, body } = await changeEmail('new@example.com');
    expect(status).toBe(500);
    expect(body.code).toBe('SERVER_ERROR');
  });

  it('returns 500 for other database errors on the UPDATE', async () => {
    queryHandler = (text, params) => {
      if (isEmailUpdate(text)) {
        const err = new Error('boom');
        err.code = 'XX000';
        throw err;
      }
      return defaultHandler(text, params);
    };

    const { status } = await changeEmail('new@example.com');
    expect(status).toBe(500);
    expect(loggedText()).not.toMatch(/new@example\.com/);
  });

  it('releases the attempt and returns 500 when the hash lookup fails', async () => {
    queryHandler = (text, params) => {
      if (isPasswordSelect(text)) {
        const err = new Error('connection lost');
        err.code = '08006';
        throw err;
      }
      return defaultHandler(text, params);
    };

    const { status } = await changeEmail('new@example.com');
    expect(status).toBe(500);
    expect(compareSpy).not.toHaveBeenCalled();
    expect(passwordAttemptLimiter.size()).toBe(0);
  });
});

describe('concurrent wrong passwords (AC-22)', () => {
  it('counts every request before the first await', async () => {
    const pendingSelects = [];
    const results = [];
    let onChange = () => {};
    const changed = () => onChange();
    const waitUntil = (condition) =>
      new Promise((resolve) => {
        onChange = () => {
          if (condition()) {
            onChange = () => {};
            resolve();
          }
        };
        onChange();
      });

    queryHandler = (text, params) => {
      if (isPasswordSelect(text)) {
        return new Promise((resolve) => {
          pendingSelects.push(() => resolve({ rows: [{ password: STORED_HASH }] }));
          changed();
        });
      }
      return defaultHandler(text, params);
    };

    const requests = Array.from({ length: 10 }, () =>
      api('PUT', '/api/user/profile/email', {
        email: 'race@example.com',
        currentPassword: WRONG_PASSWORD,
      }).then(async (res) => {
        const body = await res.json();
        const result = {
          status: res.status,
          code: body.code,
          retryAfter: res.headers.get('retry-after'),
        };
        results.push(result);
        changed();
        return result;
      })
    );

    await waitUntil(() => pendingSelects.length === 5 && results.length === 5);

    expect(results.every((r) => r.status === 429 && r.code === 'TOO_MANY_ATTEMPTS')).toBe(true);
    expect(results.every((r) => Number(r.retryAfter) > 0)).toBe(true);
    expect(compareSpy).not.toHaveBeenCalled();

    for (const release of pendingSelects) release();
    const finals = await Promise.all(requests);

    expect(finals.filter((r) => r.status === 403 && r.code === 'INVALID_PASSWORD')).toHaveLength(5);
    expect(finals.filter((r) => r.status === 429)).toHaveLength(5);
    expect(compareSpy).toHaveBeenCalledTimes(5);
    expect(passwordSelectCalls()).toHaveLength(5);
    expect(updateCalls()).toHaveLength(0);

    queryHandler = defaultHandler;
    const eleventh = await changeEmail('race@example.com', CORRECT_PASSWORD);
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('a hash read that fails after a success and new failures does not free a slot (REQ-4)', async () => {
    const pending = [];
    let onChange = () => {};
    const waitUntil = (condition) =>
      new Promise((resolve) => {
        onChange = () => {
          if (condition()) {
            onChange = () => {};
            resolve();
          }
        };
        onChange();
      });

    // The first password SELECT is held; later ones run normally.
    queryHandler = (text, params) => {
      if (isPasswordSelect(text) && pending.length === 0) {
        return new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
          onChange();
        });
      }
      return defaultHandler(text, params);
    };

    // Request 1: takes a slot, then waits on its hash read.
    const delayed = changeEmail('slow@example.com', CORRECT_PASSWORD);
    await waitUntil(() => pending.length === 1);

    // Request 2: correct password, clears the entry request 1 counted in.
    expect((await changeEmail('fast@example.com', CORRECT_PASSWORD)).status).toBe(200);
    expect(passwordAttemptLimiter.size()).toBe(0);

    // Five wrong passwords fill a new entry.
    for (let i = 0; i < 5; i += 1) {
      expect((await changeEmail('fast@example.com', WRONG_PASSWORD)).status).toBe(403);
    }

    // Request 1's hash read now fails; its release must not touch the new entry.
    const err = new Error('connection lost');
    err.code = '08006';
    pending[0].reject(err);
    expect((await delayed).status).toBe(500);

    const refused = await changeEmail('fast@example.com', CORRECT_PASSWORD);
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('grants exactly 5 of 10 back-to-back tryAcquire calls', () => {
    const grants = Array.from({ length: 10 }, () => passwordAttemptLimiter.tryAcquire(42)).filter(
      (r) => r.ok
    );
    expect(grants).toHaveLength(5);
  });
});

describe('POST /api/user/register (AC-8, AC-12)', () => {
  const register = (body) => callJson('POST', '/api/user/register', body);

  it('rejects a missing email with 400 and no INSERT', async () => {
    for (const email of [undefined, null, '', '   ']) {
      const { status, body } = await register({ username: 'newbie', password: 'pw', email });
      expect(status).toBe(400);
      expect(body.code).toBe('INVALID_EMAIL');
    }
    expect(insertCalls()).toHaveLength(0);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('rejects invalid emails with 400 and no INSERT', async () => {
    for (const email of INVALID_EMAILS) {
      const { status, body } = await register({ username: 'newbie', password: 'pw', email });
      expect(status).toBe(400);
      expect(body.code).toBe('INVALID_EMAIL');
    }
    expect(insertCalls()).toHaveLength(0);
  });

  it('inserts the normalized email with a bcrypt hash and returns 201', async () => {
    const plain = 'plain-text-password';
    const res = await api('POST', '/api/user/register', {
      username: 'newbie',
      password: plain,
      email: '  New.User@Example.COM ',
    });

    expect(res.status).toBe(201);
    const inserts = insertCalls();
    expect(inserts).toHaveLength(1);
    const params = inserts[0][1];
    expect(params[0]).toBe('newbie');
    expect(params[1]).not.toBe(plain);
    expect(params[1]).toMatch(/^\$2[aby]\$10\$/);
    expect(bcrypt.compareSync(plain, params[1])).toBe(true);
    expect(params[4]).toBe('new.user@example.com');
    expect(loggedText()).not.toContain(plain);
  });

  it('keeps the username pre-check (409 USERNAME_TAKEN)', async () => {
    const { status, body } = await register({
      username: 'ana',
      password: 'pw',
      email: 'someone@example.com',
    });
    expect(status).toBe(409);
    expect(body).toEqual({ code: 'USERNAME_TAKEN', message: 'Username already exists' });
    expect(insertCalls()).toHaveLength(0);
  });

  it.each([
    ['user_email_lower_unique', 'EMAIL_TAKEN'],
    ['user_username_key', 'USERNAME_TAKEN'],
    ['users_username_key', 'USERNAME_TAKEN'],
  ])('maps a 23505 on %s from the INSERT to 409 %s', async (constraint, code) => {
    queryHandler = (text, params) => {
      if (isInsert(text)) {
        const err = new Error(`duplicate key value violates unique constraint "${constraint}"`);
        err.code = '23505';
        err.constraint = constraint;
        err.detail = 'Key (lower(email::text))=(racer@example.com) already exists.';
        throw err;
      }
      return defaultHandler(text, params);
    };

    const { status, body } = await register({
      username: 'racer',
      password: 'pw',
      email: 'Racer@Example.com',
    });

    expect(status).toBe(409);
    expect(body.code).toBe(code);
    const logs = loggedText();
    expect(logs).not.toMatch(/racer@example\.com/i);
    expect(logs).not.toContain('Key (');
  });

  it('returns 500 for other INSERT errors', async () => {
    queryHandler = (text, params) => {
      if (isInsert(text)) {
        const err = new Error('boom');
        err.code = '23502';
        throw err;
      }
      return defaultHandler(text, params);
    };
    const { status } = await register({ username: 'x', password: 'pw', email: 'x@example.com' });
    expect(status).toBe(500);
  });
});

describe('GET /api/user (AC-13)', () => {
  it('returns only the allowlisted session fields', async () => {
    currentUser = {
      id: 1,
      username: 'ana',
      first_name: 'Ana',
      last_name: 'Lee',
      email: 'ana@example.com',
      email_verified_at: '2026-01-01T00:00:00.000Z',
      admin: true,
      password: STORED_HASH,
      date_created: '2024-01-01',
    };

    const { status, body } = await callJson('GET', '/api/user');

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(SESSION_USER_KEYS);
    expect(body).toEqual({
      id: 1,
      username: 'ana',
      first_name: 'Ana',
      last_name: 'Lee',
      email: 'ana@example.com',
      email_verified: true,
      admin: true,
    });
    expect(JSON.stringify(body)).not.toContain(STORED_HASH);
  });

  it('reports email_verified false when email_verified_at is missing', async () => {
    currentUser = { id: 2, username: 'bo', admin: false, password: STORED_HASH };
    const { body } = await callJson('GET', '/api/user');
    expect(Object.keys(body)).toEqual(SESSION_USER_KEYS);
    expect(body.email_verified).toBe(false);
    expect(body).not.toHaveProperty('password');
  });
});

describe('collaborator reads stay id and username only (AC-14)', () => {
  const owner = { ...USER_A, email: 'owner@example.test', password: STORED_HASH };
  const member = { ...USER_B, email: 'member@example.test', password: STORED_HASH };

  beforeEach(() => {
    queryHandler = (text) => {
      if (text.includes('FROM "trips" t')) return { rows: [{ trip_id: 5, user_id: owner.id }] };
      return { rows: [text.includes('WHERE "id" = $1') ? owner : member] };
    };
  });

  it('returns only id and username from the owner and member queries', async () => {
    const { status, body } = await callJson('GET', '/api/collaborators/5');
    expect(status).toBe(200);
    expect(body).toEqual({
      owner: { id: 1, username: 'ana' },
      collaborators: [{ id: 2, username: 'bo' }],
      isOwner: true,
    });
    expect(querySpy).toHaveBeenCalledTimes(3);
    const [, ownerQuery, list] = querySpy.mock.calls.map(([sql]) => flatSql(sql));
    expect(ownerQuery).toMatch(/^SELECT "id", "username" FROM "user" WHERE/);
    expect(list).toMatch(
      /^SELECT DISTINCT u\."id", u\."username" FROM "collaborators" c JOIN "user" u/
    );
    expect([ownerQuery, list].join(' ')).not.toMatch(/email|password|\*/i);
  });

  it('allows only the owner to search and projects only id and username', async () => {
    currentUser = USER_B;
    const url = '/api/collaborators/5/search?q=fixture';
    expect((await callJson('GET', url)).status).toBe(403);
    expect(querySpy).toHaveBeenCalledTimes(1);
    currentUser = USER_A;
    const { status, body } = await callJson('GET', url);
    expect(status).toBe(200);
    expect(body).toEqual([{ id: 2, username: 'bo' }]);
    expect(querySpy).toHaveBeenCalledTimes(3);
    const sql = flatSql(querySpy.mock.calls.at(-1)[0]);
    expect(sql).toMatch(/^SELECT u\."id", u\."username" FROM "user" u WHERE/);
    expect(sql).not.toMatch(/email|password|\*/i);
  });
});

it.each(['access', 'owner'])(
  'redacts database diagnostics when the collaborator %s query fails',
  async (stage) => {
    queryHandler = (text) => {
      if (stage === 'owner' && text.includes('FROM "trips" t'))
        return { rows: [{ trip_id: 5, user_id: USER_A.id }] };
      throw Object.assign(new Error('private@example.test'), {
        code: 'XX000',
        detail: STORED_HASH,
      });
    };
    expect((await callJson('GET', '/api/collaborators/5')).status).toBe(500);
    expect(loggedText()).toContain('XX000');
    expect(loggedText()).not.toContain('private@example.test');
    expect(loggedText()).not.toContain(STORED_HASH);
  }
);

// Keep last: it also checks every SQL text recorded by the tests above.
describe('backup table is never referenced by application code (AC-23)', () => {
  const FORBIDDEN = 'user_email_backup';
  const thisFile = fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(thisFile), '..', '..');

  const listSourceFiles = (dir) => {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        found.push(...listSourceFiles(full));
      } else if (/\.(js|jsx|mjs)$/.test(entry.name)) {
        found.push(full);
      }
    }
    return found;
  };

  it('no .js/.jsx/.mjs file under server/ or src/ mentions it', () => {
    const files = [
      ...listSourceFiles(path.join(repoRoot, 'server')),
      ...listSourceFiles(path.join(repoRoot, 'src')),
    ].filter((file) => path.resolve(file) !== path.resolve(thisFile));

    expect(files.length).toBeGreaterThan(20);
    const offenders = files.filter((file) => fs.readFileSync(file, 'utf8').includes(FORBIDDEN));
    expect(offenders).toEqual([]);
  });

  it('no SQL sent by the tested routes mentions it', () => {
    expect(sqlLog.length).toBeGreaterThan(0);
    expect(sqlLog.filter((text) => text.includes(FORBIDDEN))).toEqual([]);
  });
});
