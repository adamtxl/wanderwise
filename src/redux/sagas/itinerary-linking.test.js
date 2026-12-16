/* WP-02G.2A F8 behavioral saga tests with controlled async responses. */
import axios from 'axios';
import { runSaga, stdChannel } from 'redux-saga';
import { fork } from 'redux-saga/effects';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import itinerarySaga from './itinerary.saga';
import itineraryMapItemsSaga from './itineraryMapItems.saga';
import itineraryReducer from '../reducers/itinerary.reducer';

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() },
}));

const tick = () => new Promise((r) => setTimeout(r, 10));

function harness() {
  const dispatched = [];
  let state = itineraryReducer(undefined, { type: '@@INIT' });
  const channel = stdChannel();
  runSaga(
    {
      channel,
      dispatch: (action) => {
        dispatched.push(action);
        state = itineraryReducer(state, action);
        channel.put(action);
      },
      getState: () => ({ itineraries: state }),
    },
    function* root() {
      yield fork(itinerarySaga);
      yield fork(itineraryMapItemsSaga);
    }
  );
  return {
    dispatched,
    send: (a) => {
      state = itineraryReducer(state, a);
      channel.put(a);
    },
    getState: () => state,
  };
}


beforeEach(() => vi.clearAllMocks());

describe('F8 map refresh ordering', () => {
  it('delayed link: trip-level refresh only after confirmation, one mutation', async () => {
    let resolveLink;
    axios.post.mockImplementation((url) => {
      if (url.includes('/map-items')) {
        return new Promise((r) => {
          resolveLink = () => r({ data: {} });
        });
      }
      return Promise.resolve({ data: { data: { itinerary_id: 5 } } });
    });
    axios.get.mockResolvedValue({ data: [] });
    const { dispatched, send } = harness();
    send({
      type: 'ADD_ITINERARY',
      payload: { tripId: 1, itinerary: { map_item_id: 7 } },
    });
    await tick();
    await tick();
    // Link still pending: no trip-level refresh yet.
    expect(
      dispatched.some((a) => a.type === 'FETCH_ITINERARIES_WITH_MAP_ITEMS')
    ).toBe(false);
    resolveLink();
    await tick();
    await tick();
    expect(
      dispatched.some((a) => a.type === 'FETCH_ITINERARIES_WITH_MAP_ITEMS')
    ).toBe(true);
    const mutations = axios.post.mock.calls.filter(([u]) => u.includes('/map-items'));
    expect(mutations).toHaveLength(1);
  });

  it('ordinary creation without pin refreshes, no link mutation', async () => {
    axios.post.mockResolvedValue({ data: { data: { itinerary_id: 5 } } });
    axios.get.mockResolvedValue({ data: [] });
    const { dispatched, send } = harness();
    send({ type: 'ADD_ITINERARY', payload: { tripId: 1, itinerary: {} } });
    await tick();
    await tick();
    expect(
      dispatched.some((a) => a.type === 'FETCH_ITINERARIES_WITH_MAP_ITEMS')
    ).toBe(true);
    expect(axios.post.mock.calls.filter(([u]) => u.includes('/map-items'))).toHaveLength(0);
  });

  it('link failure does not refresh trip-level map data', async () => {
    axios.post.mockImplementation((url) =>
      url.includes('/map-items')
        ? Promise.reject(new Error('link failed'))
        : Promise.resolve({ data: { data: { itinerary_id: 5 } } })
    );
    axios.get.mockResolvedValue({ data: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { dispatched, send } = harness();
    send({
      type: 'ADD_ITINERARY',
      payload: { tripId: 1, itinerary: { map_item_id: 7 } },
    });
    await tick();
    await tick();
    expect(
      dispatched.some((a) => a.type === 'FETCH_ITINERARIES_WITH_MAP_ITEMS')
    ).toBe(false);
  });

  it('unlink uses composite route exactly once', async () => {
    axios.delete.mockResolvedValue({ data: {} });
    axios.get.mockResolvedValue({ data: [] });
    const { send } = harness();
    send({
      type: 'DELETE_ITINERARY_MAP_ITEM',
      payload: { itinerary_id: 5, map_item_id: 7 },
    });
    await tick();
    await tick();
    expect(axios.delete).toHaveBeenCalledTimes(1);
    expect(axios.delete).toHaveBeenCalledWith('/api/itinerary/5/map-items/7');
  });
});

describe('F9 out-of-order joined map responses', () => {
  function deferredGet() {
    const resolvers = [];
    axios.get.mockImplementation(
      () =>
        new Promise((r) => {
          resolvers.push((data) => r({ data: { data } }));
        })
    );
    return resolvers;
  }

  it('older same-trip request resolving after newer success is discarded', async () => {
    const resolvers = deferredGet();
    const { send, getState } = harness();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 1 });
    await tick();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 1 });
    await tick();
    resolvers[1]([{ itinerary_id: 5, map_item_id: 7 }]);
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 5, map_item_id: 7 },
    ]);
    resolvers[0]([]);
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 5, map_item_id: 7 },
    ]);
  });

  it('older request resolving after navigation to another trip is discarded', async () => {
    const resolvers = deferredGet();
    const { send, getState } = harness();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 1 });
    await tick();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 2 });
    await tick();
    resolvers[1]([{ itinerary_id: 9, map_item_id: 3 }]);
    await tick();
    resolvers[0]([{ itinerary_id: 5, map_item_id: 7 }]);
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 9, map_item_id: 3 },
    ]);
  });

  it('ordinary joined-map fetch stores response; delayed link still one mutation', async () => {
    let resolveLink;
    axios.post.mockImplementation((url) =>
      url.includes('/map-items')
        ? new Promise((r) => {
            resolveLink = () => r({ data: {} });
          })
        : Promise.resolve({ data: { data: { itinerary_id: 5 } } })
    );
    axios.get.mockResolvedValue({
      data: { data: [{ itinerary_id: 5, map_item_id: 7 }] },
    });
    const { send, getState } = harness();
    send({
      type: 'ADD_ITINERARY',
      payload: { tripId: 1, itinerary: { map_item_id: 7 } },
    });
    await tick();
    await tick();
    resolveLink();
    await tick();
    await tick();
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 5, map_item_id: 7 },
    ]);
    expect(
      axios.post.mock.calls.filter(([u]) => u.includes('/map-items'))
    ).toHaveLength(1);
  });
});

describe('F10 mutation refresh after navigation', () => {
  function setupDelayedLink() {
    let resolveLink;
    axios.post.mockImplementation((url) =>
      url.includes('/map-items')
        ? new Promise((r) => {
            resolveLink = () => r({ data: {} });
          })
        : Promise.resolve({ data: { data: { itinerary_id: 5 } } })
    );
    return () => resolveLink();
  }

  it('destination loaded: trip1 link completion does not replace trip2 data', async () => {
    const finishLink = setupDelayedLink();
    axios.get.mockImplementation((url) =>
      Promise.resolve({
        data: {
          data: url.includes('/trips/2/')
            ? [{ itinerary_id: 9, map_item_id: 3 }]
            : [{ itinerary_id: 5, map_item_id: 7 }],
        },
      })
    );
    const { send, getState } = harness();
    send({
      type: 'ADD_ITINERARY',
      payload: { tripId: '1', itinerary: { map_item_id: 7 } },
    });
    await tick();
    await tick();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 2 });
    await tick();
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 9, map_item_id: 3 },
    ]);
    finishLink();
    await tick();
    await tick();
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 9, map_item_id: 3 },
    ]);
    // Mutation still completed exactly once.
    expect(
      axios.post.mock.calls.filter(([u]) => u.includes('/map-items'))
    ).toHaveLength(1);
  });

  it('destination still loading: pending trip2 fetch is not superseded', async () => {
    const finishLink = setupDelayedLink();
    let resolveTrip2;
    axios.get.mockImplementation((url) =>
      url.includes('/trips/2/')
        ? new Promise((r) => {
            resolveTrip2 = () =>
              r({ data: { data: [{ itinerary_id: 9, map_item_id: 3 }] } });
          })
        : Promise.resolve({ data: { data: [{ itinerary_id: 5, map_item_id: 7 }] } })
    );
    const { send, getState } = harness();
    send({
      type: 'ADD_ITINERARY',
      payload: { tripId: 1, itinerary: { map_item_id: 7 } },
    });
    await tick();
    await tick();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: '2' });
    await tick();
    finishLink();
    await tick();
    await tick();
    resolveTrip2();
    await tick();
    await tick();
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 9, map_item_id: 3 },
    ]);
  });

  it('navigation back to original trip before completion refreshes it', async () => {
    const finishLink = setupDelayedLink();
    axios.get.mockResolvedValue({
      data: { data: [{ itinerary_id: 5, map_item_id: 7 }] },
    });
    const { send, getState, dispatched } = harness();
    send({
      type: 'ADD_ITINERARY',
      payload: { tripId: 1, itinerary: { map_item_id: 7 } },
    });
    await tick();
    await tick();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 2 });
    await tick();
    send({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: '1' });
    await tick();
    finishLink();
    await tick();
    await tick();
    await tick();
    expect(
      dispatched.filter(
        (a) => a.type === 'FETCH_ITINERARIES_WITH_MAP_ITEMS' && String(a.payload) === '1'
      ).length
    ).toBeGreaterThanOrEqual(1);
    expect(getState().itinerariesWithMapItems).toEqual([
      { itinerary_id: 5, map_item_id: 7 },
    ]);
  });
});
