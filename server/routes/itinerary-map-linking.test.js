/* WP-02G.2A map linking tests. Mocked pool, ephemeral ports. */
const { afterEach, describe, expect, it, vi } = require('vitest/dist/index.js');
const express = require('express');
const fs = require('fs');
const path = require('path');
const pool = require('../modules/pool');
const itineraryRouter = require('./itinerary.router');
const legacyRouter = require('./itineraryMapItemsRouter');

let server;
let links;
let access;

function mockPool() {
  links = [{ itinerary_id: 5, map_item_id: 7 }];
  access = true;
  pool.query = vi.fn(async (sql, params = []) => {
    const s = String(sql);
    if (/AS "allowed"/.test(s)) {
      return { rows: [{ allowed: access }] };
    }
    if (/INSERT INTO itinerary_map_items/.test(s)) {
      const exists = links.some(
        (l) => l.itinerary_id === Number(params[0]) && l.map_item_id === Number(params[1])
      );
      if (exists && /ON CONFLICT/.test(s)) return { rows: [] };
      const row = { itinerary_id: Number(params[0]), map_item_id: Number(params[1]) };
      links.push(row);
      return { rows: [row] };
    }
    if (/DELETE FROM itinerary_map_items/.test(s)) {
      const before = links.length;
      links = links.filter(
        (l) => !(l.itinerary_id === Number(params[0]) && l.map_item_id === Number(params[1]))
      );
      return { rows: before > links.length ? [{ itinerary_id: 5 }] : [], rowCount: before - links.length };
    }
    if (/SELECT \* FROM itinerary_map_items/.test(s)) {
      return {
        rows: links.filter(
          (l) => l.itinerary_id === Number(params[0]) && l.map_item_id === Number(params[1])
        ),
      };
    }
    return { rows: access ? [{ itinerary_id: 5, trip_id: 1 }] : [] };
  });
}

async function start(userId = 1) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (userId) req.user = { id: userId };
    req.isAuthenticated = () => Boolean(userId);
    next();
  });
  app.use('/api/itinerary', itineraryRouter);
  app.use('/api/itinerary_map_items', legacyRouter);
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

describe('WP-02G.2A linking', () => {
  it('links via composite route, duplicate prevented idempotently', async () => {
    mockPool();
    const base = await start();
    const first = await fetch(`${base}/api/itinerary/5/map-items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ map_item_id: 9 }),
    });
    expect(first.status).toBe(201);
    const dup = await fetch(`${base}/api/itinerary/5/map-items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ map_item_id: 9 }),
    });
    expect(dup.status).toBe(200);
    expect(links.filter((l) => l.map_item_id === 9)).toHaveLength(1);
  });

  it('unlinks by itinerary_id and map_item_id only', async () => {
    mockPool();
    links.push({ itinerary_id: 6, map_item_id: 7 });
    const base = await start();
    const res = await fetch(`${base}/api/itinerary/5/map-items/7`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(links).toEqual([{ itinerary_id: 6, map_item_id: 7 }]);
    const again = await fetch(`${base}/api/itinerary/5/map-items/7`, { method: 'DELETE' });
    expect(again.status).toBe(404);
  });

  it('broken legacy PUT/DELETE by id are retired', async () => {
    mockPool();
    const base = await start();
    expect(
      (await fetch(`${base}/api/itinerary_map_items/7`, { method: 'DELETE' })).status
    ).toBe(404);
    expect(links).toHaveLength(1);
  });

  it('single saga watcher per map action, scoped URLs', () => {
    const sagaDir = path.join(__dirname, '../../src/redux/sagas');
    const all = fs
      .readdirSync(sagaDir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(path.join(sagaDir, f), 'utf8'))
      .join('\n');
    // Read watcher is takeLatest (WP-03H.1 F13); mutations takeEvery.
    expect(all.match(/takeLatest\('FETCH_ITINERARY_MAP_ITEMS'/g)).toHaveLength(1);
    for (const action of ['ADD_ITINERARY_MAP_ITEM', 'DELETE_ITINERARY_MAP_ITEM']) {
      const watchers = all.match(new RegExp(`takeEvery\\('${action}'`, 'g')) || [];
      expect(watchers).toHaveLength(1);
    }
    expect(all).not.toContain("axios.post, '/api/itinerary_map_items'");
    expect(all).not.toContain('axios.put, `/api/itinerary_map_items/');
    expect(all).not.toContain('axios.delete, `/api/itinerary_map_items/');
    expect(all).toContain('/map-items');
  });
});

describe('F7 duplicate-link consistency', () => {
  it('legacy POST existing link returns 200 with valid data, new 201', async () => {
    mockPool();
    const base = await start();
    const existing = await fetch(`${base}/api/itinerary_map_items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itinerary_id: 5, map_item_id: 7 }),
    });
    expect(existing.status).toBe(200);
    expect(await existing.json()).toEqual({ itinerary_id: 5, map_item_id: 7 });
    const created = await fetch(`${base}/api/itinerary_map_items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itinerary_id: 5, map_item_id: 8 }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ itinerary_id: 5, map_item_id: 8 });
  });

  it('concurrent unlink during scoped POST retries and returns valid data', async () => {
    mockPool();
    let firstSelect = true;
    const orig = pool.query;
    pool.query = vi.fn(async (sql, params) => {
      if (/SELECT \* FROM itinerary_map_items/.test(String(sql)) && firstSelect) {
        firstSelect = false;
        links = links.filter((l) => l.map_item_id !== 7); // concurrent unlink
        return { rows: [] };
      }
      return orig(sql, params);
    });
    const base = await start();
    const res = await fetch(`${base}/api/itinerary/5/map-items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ map_item_id: 7 }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({ itinerary_id: 5, map_item_id: 7 });
  });
});
