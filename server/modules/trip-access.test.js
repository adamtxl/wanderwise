/*
  checkTripAccess + requireTripOwner middleware tests. THE DATABASE IS MOCKED:
  pool.query is replaced with an in-memory fake on the same module instance the
  middleware uses. No real PostgreSQL connection
  is opened and no external network service is called; the only network
  traffic is to a throwaway Express app on an ephemeral 127.0.0.1 port.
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

const { rejectUnauthenticated } = require('./authentication-middleware');
const pool = require('./pool');
const { checkTripAccess, requireTripOwner } = require('./trip-access');

const OWNER = 1;
const COLLABORATOR = 2;
const STRANGER = 3;
const TRIP_ID = 10;

const trips = [{ trip_id: TRIP_ID, user_id: OWNER, trip_name: 'Mock trip' }];
const collaborators = [{ trip_id: TRIP_ID, user_id: COLLABORATOR }];

const isMember = (tripId, userId) =>
  trips.some((t) => t.trip_id === tripId && t.user_id === userId) ||
  collaborators.some((c) => c.trip_id === tripId && c.user_id === userId);

// Mocked database: answers only the checkTripAccess lookup.
const fakeQuery = async (sql, params) => {
  if (/FROM "trips" t/.test(sql)) {
    const [tripId, userId] = params;
    const rows = trips.filter((t) => t.trip_id === tripId && isMember(tripId, userId));
    return { rows, rowCount: rows.length };
  }
  throw new Error(`Unexpected SQL sent to mocked pool.query: ${sql}`);
};

const realQuery = pool.query;
const realConnect = pool.connect;
let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  // Fake authentication: the x-test-user-id header stands in for a session.
  app.use((req, res, next) => {
    const id = req.get('x-test-user-id');
    req.user = id ? { id: Number(id), username: `user${id}` } : undefined;
    req.isAuthenticated = () => Boolean(req.user);
    next();
  });
  app.get(
    '/trips/:tripId/owner-only',
    rejectUnauthenticated,
    checkTripAccess,
    requireTripOwner,
    (req, res) => res.json({ ok: true, tripId: req.trip.trip_id })
  );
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
  pool.query = fakeQuery;
  pool.connect = () => {
    throw new Error('Tests must not open a real database connection');
  };
});

afterEach(() => {
  pool.query = realQuery;
  pool.connect = realConnect;
});

const get = (path, userId) => {
  const headers = userId ? { 'x-test-user-id': String(userId) } : {};
  return fetch(`${baseUrl}${path}`, { headers });
};

describe('requireTripOwner (mocked database)', () => {
  it('returns 401 when logged out (mocked database)', async () => {
    const res = await get(`/trips/${TRIP_ID}/owner-only`);
    expect(res.status).toBe(401);
  });

  it('returns 404 for a user who is not a trip member (mocked database)', async () => {
    const res = await get(`/trips/${TRIP_ID}/owner-only`, STRANGER);
    expect(res.status).toBe(404);
  });

  it('returns 403 {success:false,message} for a collaborator (mocked database)', async () => {
    const res = await get(`/trips/${TRIP_ID}/owner-only`, COLLABORATOR);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(typeof body.message).toBe('string');
  });

  it('calls next() for the trip owner (mocked database)', async () => {
    const res = await get(`/trips/${TRIP_ID}/owner-only`, OWNER);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, tripId: TRIP_ID });
  });

  it('compares req.trip.user_id with req.user.id directly (no database involved)', () => {
    let statusCode;
    let body;
    let nextCalled = false;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      },
    };

    requireTripOwner({ user: { id: 2 }, trip: { user_id: 1 } }, res, () => {
      nextCalled = true;
    });
    expect(statusCode).toBe(403);
    expect(body.success).toBe(false);
    expect(nextCalled).toBe(false);

    requireTripOwner({ user: { id: 1 }, trip: { user_id: 1 } }, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });
});
