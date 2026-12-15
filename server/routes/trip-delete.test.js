/* WP-02E.1 shared-trip deletion tests. Deterministic mocked client;
   real PostgreSQL procedure in docs/wp-02e1-pg-integration.md. */
const { afterEach, describe, expect, it, vi } = require('vitest/dist/index.js');
const express = require('express');
const pool = require('../modules/pool');
const tripRouter = require('./trip.router');

let server;
let db;
let failAt;
let releaseCalls;

function reset() {
  db = {
    trips: [
      { trip_id: 10, user_id: 1 },
      { trip_id: 11, user_id: 1 },
    ],
    collaborators: [
      { trip_id: 10, user_id: 2 },
      { trip_id: 10, user_id: 3 },
      { trip_id: 11, user_id: 2 },
    ],
  };
  failAt = null;
  releaseCalls = [];
}

function fakeClient() {
  let snapshot = null;
  return {
    async query(sql, params = []) {
      const s = String(sql);
      const stage = s.startsWith('BEGIN')
        ? 'begin'
        : s.startsWith('COMMIT')
          ? 'commit'
          : s.startsWith('ROLLBACK')
            ? 'rollback'
            : /FROM "trips".*FOR UPDATE/.test(s)
              ? 'lock'
              : /DELETE FROM "collaborators"/.test(s)
                ? 'memberships'
                : /DELETE FROM "trips"/.test(s)
                  ? 'trip'
                  : 'other';
      if (failAt === stage) throw new Error(`injected ${stage} failure with secret detail`);
      if (stage === 'begin') snapshot = JSON.parse(JSON.stringify(db));
      if (stage === 'rollback' && snapshot) db = snapshot;
      if (stage === 'lock') {
        const rows = db.trips.filter(
          (t) => t.trip_id === Number(params[0]) && t.user_id === params[1]
        );
        return { rows };
      }
      if (stage === 'memberships') {
        const before = db.collaborators.length;
        db.collaborators = db.collaborators.filter((c) => c.trip_id !== Number(params[0]));
        return { rows: [], rowCount: before - db.collaborators.length };
      }
      if (stage === 'trip') {
        const rows = db.trips.filter(
          (t) => t.trip_id === Number(params[0]) && t.user_id === params[1]
        );
        db.trips = db.trips.filter((t) => !rows.includes(t));
        return { rows };
      }
      return { rows: [] };
    },
    release(err) {
      releaseCalls.push(err ? 'discard' : 'release');
    },
  };
}

async function start(userId) {
  const app = express();
  app.use((req, res, next) => {
    if (userId) req.user = { id: userId };
    req.isAuthenticated = () => Boolean(userId);
    next();
  });
  app.use('/api/trip', tripRouter);
  await new Promise((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) await new Promise((r) => server.close(r));
  server = undefined;
});

describe('DELETE /api/trip/:id WP-02E.1', () => {
  it.each([
    ['unauthenticated', null, 401],
    ['non-owner stranger', 99, 404],
    ['collaborator', 2, 404],
  ])('%s cannot delete and nothing changes', async (_n, user, status) => {
    reset();
    pool.connect = vi.fn(async () => fakeClient());
    const base = await start(user);
    const res = await fetch(`${base}/api/trip/10`, { method: 'DELETE' });
    expect(res.status).toBe(status);
    expect(db.trips).toHaveLength(2);
    expect(db.collaborators).toHaveLength(3);
  });

  it('missing trip 404, no modification', async () => {
    reset();
    pool.connect = vi.fn(async () => fakeClient());
    const base = await start(1);
    expect((await fetch(`${base}/api/trip/777`, { method: 'DELETE' })).status).toBe(404);
    expect(db.collaborators).toHaveLength(3);
    expect(releaseCalls).toEqual(['release']);
  });

  it('shared trip with multiple memberships deletes atomically, unrelated untouched', async () => {
    reset();
    pool.connect = vi.fn(async () => fakeClient());
    const base = await start(1);
    const res = await fetch(`${base}/api/trip/10`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, message: 'Trip deleted successfully' });
    expect(db.trips.map((t) => t.trip_id)).toEqual([11]);
    expect(db.collaborators).toEqual([{ trip_id: 11, user_id: 2 }]);
    expect(releaseCalls).toEqual(['release']);
  });

  it('unshared trip deletes', async () => {
    reset();
    db.collaborators = db.collaborators.filter((c) => c.trip_id !== 11);
    pool.connect = vi.fn(async () => fakeClient());
    const base = await start(1);
    expect((await fetch(`${base}/api/trip/11`, { method: 'DELETE' })).status).toBe(200);
  });

  it.each(['begin', 'memberships', 'trip'])(
    '%s failure rolls back, generic 500, no leak',
    async (stage) => {
      reset();
      failAt = stage;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      pool.connect = vi.fn(async () => fakeClient());
      const base = await start(1);
      const res = await fetch(`${base}/api/trip/10`, { method: 'DELETE' });
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).not.toContain('secret detail');
      expect(db.trips).toHaveLength(2);
      expect(db.collaborators).toHaveLength(3);
      expect(releaseCalls).toHaveLength(1);
    }
  );

  it('rollback failure discards client exactly once', async () => {
    reset();
    failAt = 'rollback';
    // memberships must fail first to reach rollback; use trip failure + rollback failure
    const client = fakeClient();
    const orig = client.query.bind(client);
    client.query = async (sql, params) => {
      if (/DELETE FROM "trips"/.test(String(sql))) throw new Error('trip fail');
      return orig(sql, params);
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pool.connect = vi.fn(async () => client);
    const base = await start(1);
    expect((await fetch(`${base}/api/trip/10`, { method: 'DELETE' })).status).toBe(500);
    expect(releaseCalls).toEqual(['discard']);
  });

  it('uncertain COMMIT: 500 code, discard, no success claim', async () => {
    reset();
    failAt = 'commit';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pool.connect = vi.fn(async () => fakeClient());
    const base = await start(1);
    const res = await fetch(`${base}/api/trip/10`, { method: 'DELETE' });
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe('DELETE_COMMIT_UNCERTAIN');
    expect(releaseCalls).toEqual(['discard']);
  });

  it('connection acquisition failure 503', async () => {
    reset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pool.connect = vi.fn(async () => {
      throw new Error('no client');
    });
    const base = await start(1);
    expect((await fetch(`${base}/api/trip/10`, { method: 'DELETE' })).status).toBe(503);
    expect(db.trips).toHaveLength(2);
  });
});

describe('F1 failed rollback on missing/unauthorized', () => {
  it.each([
    ['missing', 1, 777],
    ['unauthorized collaborator', 2, 10],
  ])('%s: one rollback attempt, disposal, generic 500', async (_n, user, trip) => {
    reset();
    failAt = 'rollback';
    let rollbacks = 0;
    const client = fakeClient();
    const orig = client.query.bind(client);
    client.query = async (sql, params) => {
      if (String(sql).startsWith('ROLLBACK')) rollbacks += 1;
      return orig(sql, params);
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pool.connect = vi.fn(async () => client);
    const base = await start(user);
    const res = await fetch(`${base}/api/trip/${trip}`, { method: 'DELETE' });
    expect(res.status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(releaseCalls).toEqual(['discard']);
    expect(db.trips).toHaveLength(2);
    expect(db.collaborators).toHaveLength(3);
  });
});
