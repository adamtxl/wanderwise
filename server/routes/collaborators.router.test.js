/*
  collaborators.router tests. THE DATABASE IS MOCKED: pool.query is replaced
  with an in-memory fake on the same module instance the router uses, so these tests check routing, validation,
  authorization and the SQL/parameters the router sends. They do not verify
  real PostgreSQL behavior, the unique index or the migration. No real
  database connection is opened and no external network service is called;
  requests go to a throwaway Express app on an ephemeral 127.0.0.1 port.
*/
// Vitest 1's bare require entry throws. Node 22.12+ can require its ESM entry.
const {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} = require('vitest/dist/index.js');
const express = require('express');

const pool = require('../modules/pool');
const collaboratorsRouter = require('./collaborators.router');

const OWNER = 1;
const COLLABORATOR = 2;
const STRANGER = 3;
const NEW_USER = 4;
const MISSING_USER = 999;
const TRIP_ID = 10;

// ── Mocked database ────────────────────────────────────────────────────────

let db;
let calls;
let override;

const resetDb = () => {
  db = {
    users: [
      { id: OWNER, username: 'olivia_owner' },
      { id: COLLABORATOR, username: 'carl_collab' },
      { id: STRANGER, username: 'sam_stranger' },
      { id: NEW_USER, username: 'newbie_nora' },
      { id: 5, username: 'a%b' },
      { id: 6, username: 'axxb' },
      { id: 7, username: 'a_b' },
      { id: 8, username: 'acb' },
      { id: 9, username: 'back\\slash' },
      { id: 11, username: 'backslash' },
    ],
    trips: [{ trip_id: TRIP_ID, user_id: OWNER, trip_name: 'Mock trip' }],
    collaborators: [{ id: 1, trip_id: TRIP_ID, user_id: COLLABORATOR }],
  };
  calls = [];
  override = null;
};

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Emulates ILIKE ... ESCAPE '\' so the tests can show escaped input matches
// literally. This is an approximation for the mock, not PostgreSQL itself.
const likeToRegExp = (pattern) => {
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      source += escapeRegExp(pattern[i] ?? '');
    } else if (ch === '%') {
      source += '.*';
    } else if (ch === '_') {
      source += '.';
    } else {
      source += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${source}$`, 'is');
};

const byUsername = (a, b) => a.username.localeCompare(b.username);
const userById = (id) => db.users.find((u) => u.id === id);
const isCollaborator = (tripId, userId) =>
  db.collaborators.some((c) => c.trip_id === tripId && c.user_id === userId);
const canAccess = (t, userId) => t.user_id === userId || isCollaborator(t.trip_id, userId);
const result = (rows, rowCount = rows.length) => ({ rows, rowCount });

const fakeQuery = async (sql, params = []) => {
  calls.push({ sql, params });

  if (override) {
    const overridden = await override(sql, params);
    if (overridden !== undefined) return overridden;
  }

  // checkTripAccess
  if (/FROM "trips" t/.test(sql)) {
    const [tripId, userId] = params;
    const rows = db.trips.filter((t) => t.trip_id === tripId && canAccess(t, userId));
    return result(rows);
  }

  // Username search
  if (/ILIKE/.test(sql)) {
    const [pattern, ownerId, tripId] = params;
    const matcher = likeToRegExp(pattern);
    const rows = db.users
      .filter((u) => matcher.test(u.username))
      .filter((u) => u.id !== ownerId && !isCollaborator(tripId, u.id))
      .sort(byUsername)
      .slice(0, 10);
    return result(rows);
  }

  // Collaborator list
  if (/FROM "collaborators" c\s+JOIN "user" u/.test(sql)) {
    const [tripId, ownerId] = params;
    const rows = db.collaborators
      .filter((c) => c.trip_id === tripId && c.user_id !== ownerId)
      .map((c) => userById(c.user_id))
      .filter(Boolean)
      .sort(byUsername);
    return result(rows);
  }

  // User lookup by id
  if (/SELECT "id", "username" FROM "user" WHERE "id" = \$1/.test(sql)) {
    const user = userById(params[0]);
    return result(user ? [user] : []);
  }

  // Membership check
  if (/^\s*SELECT 1 FROM "collaborators"/.test(sql)) {
    return result(isCollaborator(params[0], params[1]) ? [{ '?column?': 1 }] : []);
  }

  if (/INSERT INTO "collaborators"/.test(sql)) {
    const [tripId, userId] = params;
    if (isCollaborator(tripId, userId)) {
      throw Object.assign(new Error('duplicate key value (mocked)'), { code: '23505' });
    }
    const id = db.collaborators.length + 1;
    db.collaborators.push({ id, trip_id: tripId, user_id: userId });
    return result([], 1);
  }

  if (/DELETE FROM "collaborators"/.test(sql)) {
    const [tripId, userId] = params;
    const before = db.collaborators.length;
    const keep = (c) => !(c.trip_id === tripId && c.user_id === userId);
    db.collaborators = db.collaborators.filter(keep);
    return result([], before - db.collaborators.length);
  }

  throw new Error(`Unexpected SQL sent to mocked pool.query: ${sql}`);
};

const sqlMatching = (re) => calls.filter((c) => re.test(c.sql));

// ── Test app ───────────────────────────────────────────────────────────────

const realQuery = pool.query;
const realConnect = pool.connect;
let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Fake authentication: the x-test-user-id header stands in for a session.
  app.use((req, res, next) => {
    const id = req.get('x-test-user-id');
    req.user = id ? { id: Number(id), username: `user${id}` } : undefined;
    req.isAuthenticated = () => Boolean(req.user);
    next();
  });
  app.use('/api/collaborators', collaboratorsRouter);
  app.use((_req, res) => res.type('html').send('<html>SPA fallback</html>'));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  resetDb();
  pool.query = fakeQuery;
  pool.connect = () => {
    throw new Error('Tests must not open a real database connection');
  };
});

afterEach(() => {
  pool.query = realQuery;
  pool.connect = realConnect;
});

const request = async (method, path, { userId, body } = {}) => {
  const headers = {};
  if (userId) headers['x-test-user-id'] = String(userId);
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}/api/collaborators${path}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
};

const searchPath = (q) => `/${TRIP_ID}/search?${new URLSearchParams({ q })}`;

const ownerOnlyRoutes = {
  add: (userId) => request('POST', `/${TRIP_ID}`, { userId, body: { userId: NEW_USER } }),
  remove: (userId) => request('DELETE', `/${TRIP_ID}/${COLLABORATOR}`, { userId }),
  search: (userId) => request('GET', searchPath('newbie'), { userId }),
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe('collaborators router authorization (mocked database)', () => {
  for (const [name, send] of Object.entries(ownerOnlyRoutes)) {
    it(`${name}: 401 logged out, 404 non-member, 403 collaborator (mocked database)`, async () => {
      expect((await send(undefined)).status).toBe(401);
      expect((await send(STRANGER)).status).toBe(404);
      const asCollaborator = await send(COLLABORATOR);
      expect(asCollaborator.status).toBe(403);
      expect(asCollaborator.body.success).toBe(false);
    });
  }

  it('add succeeds for the owner (mocked database)', async () => {
    expect((await ownerOnlyRoutes.add(OWNER)).status).toBe(201);
  });

  it('remove succeeds for the owner (mocked database)', async () => {
    expect((await ownerOnlyRoutes.remove(OWNER)).status).toBe(200);
  });

  it('search succeeds for the owner (mocked database)', async () => {
    expect((await ownerOnlyRoutes.search(OWNER)).status).toBe(200);
  });

  it('GET list: 401 logged out, 404 non-member (mocked database)', async () => {
    expect((await request('GET', `/${TRIP_ID}`)).status).toBe(401);
    expect((await request('GET', `/${TRIP_ID}`, { userId: STRANGER })).status).toBe(404);
  });

  it('GET list succeeds for the owner and for a collaborator (mocked database)', async () => {
    const asOwner = await request('GET', `/${TRIP_ID}`, { userId: OWNER });
    expect(asOwner.status).toBe(200);
    expect(asOwner.body.isOwner).toBe(true);

    const asCollaborator = await request('GET', `/${TRIP_ID}`, { userId: COLLABORATOR });
    expect(asCollaborator.status).toBe(200);
    expect(asCollaborator.body.isOwner).toBe(false);
  });
});

describe('GET /api/collaborators/:tripId (mocked database)', () => {
  it('returns {owner, collaborators, isOwner} (mocked database)', async () => {
    const res = await request('GET', `/${TRIP_ID}`, { userId: COLLABORATOR });
    expect(res.body).toEqual({
      owner: { id: OWNER, username: 'olivia_owner' },
      collaborators: [{ id: COLLABORATOR, username: 'carl_collab' }],
      isOwner: false,
    });
    const [listQuery] = sqlMatching(/FROM "collaborators" c\s+JOIN "user" u/);
    expect(listQuery.sql).toMatch(/ORDER BY u\."username"/);
    expect(listQuery.params).toEqual([TRIP_ID, OWNER]);
  });

  it('lists the owner once, as owner only, when a legacy row names them a collaborator (mocked database)', async () => {
    // Simulate a legacy row by having the mocked list query return the owner.
    override = (sql) => {
      if (/FROM "collaborators" c\s+JOIN "user" u/.test(sql)) {
        return result([
          { id: COLLABORATOR, username: 'carl_collab' },
          { id: OWNER, username: 'olivia_owner' },
        ]);
      }
      return undefined;
    };
    const res = await request('GET', `/${TRIP_ID}`, { userId: OWNER });
    expect(res.status).toBe(200);
    expect(res.body.owner).toEqual({ id: OWNER, username: 'olivia_owner' });
    expect(res.body.collaborators).toEqual([{ id: COLLABORATOR, username: 'carl_collab' }]);
    const [listQuery] = sqlMatching(/FROM "collaborators" c\s+JOIN "user" u/);
    expect(listQuery.sql).toMatch(/c\."user_id" <> \$2/);
  });

  it('old /add, /remove and /non-collaborators routes return 404 (mocked database)', async () => {
    const add = await request('POST', '/add', {
      userId: OWNER,
      body: { tripId: TRIP_ID, userId: NEW_USER },
    });
    expect(add.status).toBe(404);

    const remove = await request('DELETE', '/remove', {
      userId: OWNER,
      body: { tripId: TRIP_ID, userId: COLLABORATOR },
    });
    expect(remove.status).toBe(404);

    const nonCollaborators = await request('GET', `/non-collaborators/${TRIP_ID}`, {
      userId: OWNER,
    });
    expect(nonCollaborators.status).toBe(404);

    expect(sqlMatching(/INSERT|DELETE/)).toHaveLength(0);
  });
});

describe('POST /api/collaborators/:tripId (mocked database)', () => {
  const add = (body) => request('POST', `/${TRIP_ID}`, { userId: OWNER, body });

  it('returns 201 with the added {id, username} (mocked database)', async () => {
    const res = await add({ userId: NEW_USER });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: NEW_USER, username: 'newbie_nora' });

    const [insert] = sqlMatching(/INSERT INTO "collaborators"/);
    expect(insert.sql).toMatch(/VALUES \(\$1, \$2\)/);
    expect(insert.params).toEqual([TRIP_ID, NEW_USER]);
  });

  it('returns 400 for an invalid userId (mocked database)', async () => {
    for (const userId of [undefined, null, 'abc', 0, -1, 1.5, '4x', true, 2 ** 31]) {
      const res = await add({ userId });
      expect(res.status, `userId ${String(userId)}`).toBe(400);
    }
    expect(sqlMatching(/INSERT/)).toHaveLength(0);
  });

  it('returns 400 when adding the trip owner (mocked database)', async () => {
    const res = await add({ userId: OWNER });
    expect(res.status).toBe(400);
    expect(sqlMatching(/INSERT/)).toHaveLength(0);
  });

  it('returns 404 when the user does not exist (mocked database)', async () => {
    const res = await add({ userId: MISSING_USER });
    expect(res.status).toBe(404);
    expect(sqlMatching(/INSERT/)).toHaveLength(0);
  });

  it('returns 409 for an existing membership without running the INSERT (mocked database)', async () => {
    const res = await add({ userId: COLLABORATOR });
    expect(res.status).toBe(409);
    const membershipQueries = sqlMatching(/^\s*SELECT 1 FROM "collaborators"/);
    expect(membershipQueries).toHaveLength(1);
    expect(membershipQueries[0].params).toEqual([TRIP_ID, COLLABORATOR]);
    expect(sqlMatching(/INSERT/)).toHaveLength(0);
  });

  it('returns 409, not 500, when the mocked INSERT raises unique violation 23505', async () => {
    override = (sql) => {
      if (/INSERT INTO "collaborators"/.test(sql)) {
        throw Object.assign(new Error('duplicate key value (mocked)'), { code: '23505' });
      }
      return undefined;
    };
    const res = await add({ userId: NEW_USER });
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
  });

  it('returns 500 with a generic message for other mocked database errors', async () => {
    override = (sql) => {
      if (/INSERT INTO "collaborators"/.test(sql)) {
        throw Object.assign(new Error('connection reset (mocked)'), { code: '08006' });
      }
      return undefined;
    };
    const res = await add({ userId: NEW_USER });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message: 'Internal server error' });
  });
});

describe('DELETE /api/collaborators/:tripId/:userId (mocked database)', () => {
  const remove = (userId) => request('DELETE', `/${TRIP_ID}/${userId}`, { userId: OWNER });

  it('returns 200 and deletes with SQL parameterized on trip_id and user_id (mocked database)', async () => {
    const res = await remove(COLLABORATOR);
    expect(res.status).toBe(200);
    expect(db.collaborators).toHaveLength(0);

    const [del] = sqlMatching(/DELETE FROM "collaborators"/);
    expect(del.sql).toMatch(/WHERE "trip_id" = \$1 AND "user_id" = \$2/);
    expect(del.params).toEqual([TRIP_ID, COLLABORATOR]);
    // Apart from the $n placeholders, no ids appear in the SQL text.
    expect(del.sql.replace(/\$\d+/g, '')).not.toMatch(/\d/);
  });

  it('returns 404 when the user is not a collaborator (mocked database)', async () => {
    const res = await remove(NEW_USER);
    expect(res.status).toBe(404);
  });

  it('returns 400 when removing the owner (mocked database)', async () => {
    const res = await remove(OWNER);
    expect(res.status).toBe(400);
    expect(sqlMatching(/DELETE/)).toHaveLength(0);
  });

  it('returns 400 for an invalid userId (mocked database)', async () => {
    expect((await remove('abc')).status).toBe(400);
    expect((await remove(0)).status).toBe(400);
    expect(sqlMatching(/DELETE/)).toHaveLength(0);
  });
});

describe('GET /api/collaborators/:tripId/search (mocked database)', () => {
  const search = (q) => request('GET', searchPath(q), { userId: OWNER });
  const usernameSearches = () => sqlMatching(/ILIKE/);

  it('returns 400 for short, blank or long queries without running the username search (mocked database)', async () => {
    for (const q of ['', '   ', 'ab', '  ab  ', 'x'.repeat(51), `  ${'x'.repeat(51)}  `]) {
      const res = await search(q);
      expect(res.status, `q ${JSON.stringify(q)}`).toBe(400);
    }
    const missing = await request('GET', `/${TRIP_ID}/search`, { userId: OWNER });
    expect(missing.status).toBe(400);

    expect(usernameSearches()).toHaveLength(0);
    // Only the authentication/trip-access lookup ran before validation.
    expect(calls.every((c) => /FROM "trips" t/.test(c.sql))).toBe(true);
  });

  it('accepts exactly 3 and exactly 50 trimmed characters (mocked database)', async () => {
    expect((await search('  new  ')).status).toBe(200);
    expect((await search('x'.repeat(50))).status).toBe(200);
  });

  it('binds an escaped pattern and keeps q out of the SQL text (mocked database)', async () => {
    const res = await search(' a%b ');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 5, username: 'a%b' }]);

    const [query] = usernameSearches();
    expect(query.params).toEqual(['%a\\%b%', OWNER, TRIP_ID]);
    expect(query.sql).not.toContain('a%b');
    expect(query.sql).toMatch(/ILIKE \$1 ESCAPE '\\'/);
    expect(query.sql).toMatch(/ORDER BY u\."username"/);
    expect(query.sql).toMatch(/LIMIT 10\b/);
    expect(query.sql).toMatch(/u\."id" <> \$2/);
    expect(query.sql).toMatch(/NOT EXISTS \([\s\S]*"collaborators"[\s\S]*\$3/);
  });

  it('escapes underscores so they match literally (mocked database)', async () => {
    const res = await search('a_b');
    expect(res.body).toEqual([{ id: 7, username: 'a_b' }]);
    expect(usernameSearches()[0].params[0]).toBe('%a\\_b%');
  });

  it('escapes backslashes first so they match literally (mocked database)', async () => {
    const res = await search('k\\s');
    expect(res.body).toEqual([{ id: 9, username: 'back\\slash' }]);
    expect(usernameSearches()[0].params[0]).toBe('%k\\\\s%');
  });

  it('escapes a mix of backslash, percent and underscore (mocked database)', async () => {
    await search('\\%_');
    expect(usernameSearches()[0].params[0]).toBe('%\\\\\\%\\_%');
  });

  it('returns only id and username, excluding the owner and existing collaborators (mocked database)', async () => {
    db.users.push({ id: 20, username: 'NewbieUpper', password: 'hash', admin: true });
    const res = await search('NEWBIE');
    expect(res.body).toEqual([
      { id: NEW_USER, username: 'newbie_nora' },
      { id: 20, username: 'NewbieUpper' },
    ]);
    expect((await search('olivia')).body).toEqual([]);
    expect((await search('carl')).body).toEqual([]);
  });

  it('returns at most 10 users (mocked database applies the SQL LIMIT)', async () => {
    for (let i = 1; i <= 12; i += 1) {
      db.users.push({ id: 100 + i, username: `traveler${String(i).padStart(2, '0')}` });
    }
    const res = await search('traveler');
    expect(res.body).toHaveLength(10);
    expect(res.body[0].username).toBe('traveler01');
  });
});
