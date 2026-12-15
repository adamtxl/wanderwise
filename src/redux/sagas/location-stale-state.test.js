/* WP-03H.1 F11-F16: actual sagas, root reducer, deferred HTTP. */
import axios from 'axios';
import { runSaga, stdChannel } from 'redux-saga';
import { fork } from 'redux-saga/effects';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import itinerarySaga from './itinerary.saga';
import itineraryMapItemsSaga from './itineraryMapItems.saga';
import locationsSaga, { combineLocations } from './location.saga';
import rootReducer from '../reducers/_root.reducer';

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() },
}));

const tick = () => new Promise((r) => setTimeout(r, 10));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

function harness() {
  let state = rootReducer(undefined, { type: '@@INIT' });
  const channel = stdChannel();
  const dispatch = (action) => {
    state = rootReducer(state, action);
    channel.put(action);
  };
  runSaga({ channel, dispatch, getState: () => state }, function* root() {
    yield fork(itinerarySaga);
    yield fork(itineraryMapItemsSaga);
    yield fork(locationsSaga);
  });
  return { dispatch, getState: () => state };
}

const pin = (id, lat = 10, lng = 20) => ({
  itinerary_id: id,
  latitude: lat,
  longitude: lng,
  title: `pin${id}`,
});

beforeEach(() => vi.clearAllMocks());

describe('F11/F12 navigation and request identity', () => {
  it('A populated, B pending/empty: pins cleared immediately and stay clear', async () => {
    const bOrdinary = deferred();
    const bJoined = deferred();
    axios.get.mockImplementation((url) => {
      if (url.includes('/itinerary/1/')) return Promise.resolve({ data: { data: [pin(5)] } });
      if (url.includes('/trips/1/')) return Promise.resolve({ data: { data: [] } });
      if (url.includes('/itinerary/2/')) return bOrdinary.promise;
      return bJoined.promise;
    });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 1 });
    await tick();
    await tick();
    expect(getState().location.locations).toHaveLength(1);
    dispatch({ type: 'FETCH_ITINERARIES', payload: '2' });
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: '2' });
    // Intermediate: no A pins while B pending.
    expect(getState().itineraries.itineraries).toEqual([]);
    expect(getState().location.locations).toEqual([]);
    bOrdinary.resolve({ data: { data: [] } });
    bJoined.resolve({ data: { data: [] } });
    await tick();
    await tick();
    expect(getState().location.locations).toEqual([]);
    expect(getState().location.loading).toBe(false);
  });

  it('B failure does not resurrect A pins; loading settles', async () => {
    axios.get.mockImplementation((url) => {
      if (url.includes('/1/')) return Promise.resolve({ data: { data: [pin(5)] } });
      return Promise.reject({ response: { status: 500 } });
    });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    await tick();
    await tick();
    expect(getState().location.locations).toHaveLength(1);
    dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 2 });
    await tick();
    await tick();
    expect(getState().location.locations).toEqual([]);
    expect(getState().location.loading).toBe(false);
  });

  it('same-trip stale ordinary response cannot overwrite newer', async () => {
    const first = deferred();
    let call = 0;
    axios.get.mockImplementation(() => {
      call += 1;
      if (call === 1) return first.promise;
      return Promise.resolve({ data: { data: [pin(9, 1, 2)] } });
    });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type: 'FETCH_ITINERARIES', payload: '1' });
    await tick();
    await tick();
    first.resolve({ data: { data: [pin(5)] } });
    await tick();
    expect(getState().itineraries.itineraries[0].itinerary_id).toBe(9);
  });

  it('joined-only coordinates work when ordinary empty, either order', async () => {
    axios.get.mockImplementation((url) =>
      url.includes('itineraries-with-map-items')
        ? Promise.resolve({ data: { data: [pin(7, 30, 40)] } })
        : Promise.resolve({ data: { data: [] } })
    );
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 3 });
    dispatch({ type: 'FETCH_ITINERARIES', payload: 3 });
    await tick();
    await tick();
    await tick();
    expect(getState().location.locations).toEqual([
      { latitude: 30, longitude: 40, title: 'pin7', itinerary_id: 7 },
    ]);
  });
});

describe('F13 session isolation', () => {
  it('logout with outstanding reads: late results do not repopulate', async () => {
    const ordinary = deferred();
    const joined = deferred();
    axios.get.mockImplementation((url) =>
      url.includes('with-map-items') ? joined.promise : ordinary.promise
    );
    const { dispatch, getState } = harness();
    dispatch({ type: 'SET_USER', payload: { id: 1 } });
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 1 });
    dispatch({ type: 'LOGOUT' });
    ordinary.resolve({ data: { data: [pin(5)] } });
    joined.resolve({ data: { data: [pin(5)] } });
    await tick();
    await tick();
    expect(getState().itineraries.itineraries).toEqual([]);
    expect(getState().location.locations).toEqual([]);
  });

  it('account replacement same trip: old result cannot replace new', async () => {
    const oldReq = deferred();
    let phase = 0;
    axios.get.mockImplementation(() => {
      phase += 1;
      return phase === 1
        ? oldReq.promise
        : Promise.resolve({ data: { data: [pin(9, 1, 2)] } });
    });
    const { dispatch, getState } = harness();
    dispatch({ type: 'SET_USER', payload: { id: 1 } });
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type: 'LOGOUT' });
    dispatch({ type: 'SET_USER', payload: { id: 2 } });
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    await tick();
    await tick();
    oldReq.resolve({ data: { data: [pin(5)] } });
    await tick();
    expect(getState().itineraries.itineraries[0].itinerary_id).toBe(9);
    expect(getState().location.locations[0].itinerary_id).toBe(9);
  });
});

describe('F14 delayed mutation refresh', () => {
  it('initial POST delayed across navigation, B loaded', async () => {
    const create = deferred();
    axios.post.mockImplementation(() => create.promise);
    axios.get.mockImplementation((url) =>
      url.includes('/2/')
        ? Promise.resolve({ data: { data: [pin(9, 1, 2)] } })
        : Promise.resolve({ data: { data: [pin(5)] } })
    );
    const { dispatch, getState } = harness();
    dispatch({
      type: 'ADD_ITINERARY',
      payload: { tripId: 1, itinerary: { activity: 'x' } },
    });
    await tick();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 2 });
    await tick();
    await tick();
    expect(getState().location.locations[0].itinerary_id).toBe(9);
    create.resolve({ data: { data: { itinerary_id: 5 } } });
    await tick();
    await tick();
    expect(getState().location.locations[0].itinerary_id).toBe(9);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });
});

describe('F16 coordinate validation', () => {
  it('rejects blanks, booleans, malformed, partial; keeps zero and distinct same-coord', () => {
    const combined = combineLocations(
      [
        { itinerary_id: 1, latitude: ' ', longitude: 5 },
        { itinerary_id: 2, latitude: true, longitude: 5 },
        { itinerary_id: 3, latitude: '0', longitude: 0 },
        { itinerary_id: 4, latitude: 10, longitude: null },
        { itinerary_id: 5, latitude: 91, longitude: 0 },
        { itinerary_id: 6, latitude: '12x', longitude: 0 },
        { itinerary_id: 7, latitude: 10, longitude: 20 },
        { itinerary_id: 8, latitude: 10, longitude: 20 },
        { itinerary_id: 7, latitude: 10, longitude: 20 },
      ],
      []
    );
    expect(combined.map((c) => c.itinerary_id)).toEqual([3, 7, 8]);
  });
});

describe('actual A-B-A and pending destination variants', () => {
  it('A to B to A loads fresh A data', async () => {
    axios.get.mockImplementation((url) =>
      Promise.resolve({
        data: { data: url.includes('/2/') ? [pin(9, 1, 2)] : [pin(5)] },
      })
    );
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    await tick(); await tick();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
    await tick(); await tick();
    expect(getState().location.locations[0].itinerary_id).toBe(9);
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    await tick(); await tick();
    expect(getState().location.locations[0].itinerary_id).toBe(5);
  });

  it('initial POST delayed while B still pending', async () => {
    const create = deferred();
    const bReq = deferred();
    axios.post.mockImplementation(() => create.promise);
    axios.get.mockImplementation((url) =>
      url.includes('/2/') ? bReq.promise : Promise.resolve({ data: { data: [pin(5)] } })
    );
    const { dispatch, getState } = harness();
    dispatch({ type: 'ADD_ITINERARY', payload: { tripId: 1, itinerary: {} } });
    await tick();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
    create.resolve({ data: { data: { itinerary_id: 5 } } });
    await tick(); await tick();
    bReq.resolve({ data: { data: [pin(9, 1, 2)] } });
    await tick(); await tick();
    expect(getState().location.locations[0].itinerary_id).toBe(9);
  });
});
