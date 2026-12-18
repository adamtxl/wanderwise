/* WP-03H.1 F24/F25 link mutation consistency. */
import axios from 'axios';
import { runSaga, stdChannel } from 'redux-saga';
import { fork } from 'redux-saga/effects';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import itinerarySaga from './itinerary.saga';
import itineraryMapItemsSaga from './itineraryMapItems.saga';
import locationsSaga from './location.saga';
import rootReducer from '../reducers/_root.reducer';

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() },
}));
const tick = () => new Promise((r) => setTimeout(r, 10));
const deferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};
function harness() {
  let state = rootReducer(undefined, { type: '@@INIT' });
  const channel = stdChannel();
  const dispatch = (a) => { state = rootReducer(state, a); channel.put(a); };
  runSaga({ channel, dispatch, getState: () => state }, function* root() {
    yield fork(itinerarySaga);
    yield fork(itineraryMapItemsSaga);
    yield fork(locationsSaga);
  });
  return { dispatch, getState: () => state };
}
beforeEach(() => vi.clearAllMocks());

describe.each([
  ['ADD_ITINERARY_MAP_ITEM', () => axios.post],
  ['DELETE_ITINERARY_MAP_ITEM', () => axios.delete],
])('F24 %s navigation', (type, mockFn) => {
  it.each(['pending', 'loaded'])('B %s not superseded', async (mode) => {
    const mutation = deferred();
    mockFn().mockImplementation(() => mutation.promise);
    const bReq = deferred();
    axios.get.mockImplementation((url) =>
      url.includes('itinerary_map_items/9')
        ? (mode === 'pending' ? bReq.promise : Promise.resolve({ data: [{ map_item_id: 3 }] }))
        : Promise.resolve({ data: { data: [] } })
    );
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type, payload: { itinerary_id: 5, map_item_id: 7 } });
    await tick();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
    dispatch({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: 9 });
    await tick(); await tick();
    mutation.resolve({ data: {} });
    await tick(); await tick();
    if (mode === 'pending') { bReq.resolve({ data: [{ map_item_id: 3 }] }); await tick(); await tick(); }
    expect(getState().itineraryMapItems.items).toEqual([{ map_item_id: 3 }]);
  });
});

describe('F24 creation-time linking navigation', () => {
  it.each(['pending', 'loaded'])('B %s not superseded, link exactly once', async (mode) => {
    const link = deferred();
    let linkCalls = 0;
    axios.post.mockImplementation((url) => {
      if (url.includes('/map-items')) { linkCalls += 1; return link.promise; }
      return Promise.resolve({ data: { data: { itinerary_id: 5 } } });
    });
    const bReq = deferred();
    axios.get.mockImplementation((url) =>
      url.includes('itinerary_map_items/9')
        ? (mode === 'pending' ? bReq.promise : Promise.resolve({ data: [{ map_item_id: 3 }] }))
        : Promise.resolve({ data: { data: [] } })
    );
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type: 'ADD_ITINERARY', payload: { tripId: 1, itinerary: { map_item_id: 7 } } });
    await tick(); await tick();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
    dispatch({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: 9 });
    await tick(); await tick();
    link.resolve({ data: {} });
    await tick(); await tick();
    if (mode === 'pending') { bReq.resolve({ data: [{ map_item_id: 3 }] }); await tick(); await tick(); }
    expect(linkCalls).toBe(1);
    expect(getState().itineraryMapItems.items).toEqual([{ map_item_id: 3 }]);
  });
});

describe('F25 active-trip link/unlink consistency', () => {
  it('link refreshes joined map; unlink removes pin; failures do not', async () => {
    let joined = [];
    axios.get.mockImplementation((url) =>
      url.includes('with-map-items')
        ? Promise.resolve({ data: { data: joined } })
        : Promise.resolve({ data: [] })
    );
    axios.post.mockImplementation(() => {
      joined = [{ itinerary_id: 5, latitude: 10, longitude: 20 }];
      return Promise.resolve({ data: {} });
    });
    axios.delete.mockImplementation(() => {
      joined = [];
      return Promise.resolve({ data: {} });
    });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_ITINERARIES', payload: 1 });
    dispatch({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: 1 });
    await tick(); await tick();
    expect(getState().location.locations).toEqual([]);
    dispatch({ type: 'ADD_ITINERARY_MAP_ITEM', payload: { itinerary_id: 5, map_item_id: 7 } });
    await tick(); await tick(); await tick();
    expect(getState().location.locations).toHaveLength(1);
    dispatch({ type: 'DELETE_ITINERARY_MAP_ITEM', payload: { itinerary_id: 5, map_item_id: 7 } });
    await tick(); await tick(); await tick();
    expect(getState().location.locations).toEqual([]);
    expect(getState().location.loading).toBe(false);
  });
});

describe('F24 follow-up: no initial selected trip', () => {
  it.each([
    ['ADD_ITINERARY_MAP_ITEM', 'pending'],
    ['ADD_ITINERARY_MAP_ITEM', 'loaded'],
    ['DELETE_ITINERARY_MAP_ITEM', 'pending'],
    ['DELETE_ITINERARY_MAP_ITEM', 'loaded'],
    ['ADD_ITINERARY_MAP_ITEM', 'unselected'],
    ['DELETE_ITINERARY_MAP_ITEM', 'unselected'],
  ])('%s without initial trip, B %s', async (type, mode) => {
    const mutation = deferred();
    (type.startsWith('ADD') ? axios.post : axios.delete).mockImplementation(
      () => mutation.promise
    );
    const bReq = deferred();
    axios.get.mockImplementation((url) =>
      url.includes('itinerary_map_items/9')
        ? mode === 'pending'
          ? bReq.promise
          : Promise.resolve({ data: [{ map_item_id: 3 }] })
        : Promise.resolve({ data: [{ map_item_id: 7 }] })
    );
    const { dispatch, getState } = harness();
    dispatch({ type, payload: { itinerary_id: 5, map_item_id: 7 } });
    await tick();
    if (mode !== 'unselected') {
      dispatch({ type: 'FETCH_ITINERARIES', payload: 2 });
      dispatch({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: 9 });
      await tick(); await tick();
    }
    mutation.resolve({ data: {} });
    await tick(); await tick();
    if (mode === 'pending') {
      bReq.resolve({ data: [{ map_item_id: 3 }] });
      await tick(); await tick();
    }
    if (mode === 'unselected') {
      expect(getState().itineraryMapItems.items).toEqual([{ map_item_id: 7 }]);
    } else {
      expect(getState().itineraryMapItems.items).toEqual([{ map_item_id: 3 }]);
    }
  });
});
