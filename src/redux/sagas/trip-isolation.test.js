/* WP-03H.3 trip detail/list isolation. */
import axios from 'axios';
import { runSaga, stdChannel } from 'redux-saga';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import tripsSaga from './trip.saga';
import rootReducer from '../reducers/_root.reducer';

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() },
}));
const tick = () => new Promise((r) => setTimeout(r, 10));
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
function harness() {
  let state = rootReducer(undefined, { type: '@@INIT' });
  const channel = stdChannel();
  const dispatch = (a) => { state = rootReducer(state, a); channel.put(a); };
  runSaga({ channel, dispatch, getState: () => state }, tripsSaga);
  return { dispatch, getState: () => state };
}
beforeEach(() => vi.clearAllMocks());

describe('WP-03H.3', () => {
  it('A-B-A stale detail rejected, pending balanced', async () => {
    const a1 = deferred(); const b = deferred(); const a2 = deferred();
    const queue = [a1, b, a2];
    axios.get.mockImplementation(() => queue.shift().promise);
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 1 });
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 2 });
    expect(getState().tripDetailReducer.currentTrip).toBeNull();
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: '1' });
    a2.resolve({ data: { data: { trip_id: 1, trip_name: 'A2' } } });
    await tick();
    b.resolve({ data: { data: { trip_id: 2, trip_name: 'B' } } });
    a1.resolve({ data: { data: { trip_id: 1, trip_name: 'A1' } } });
    await tick(); await tick();
    expect(getState().tripDetailReducer.currentTrip.data.trip_name).toBe('A2');
    expect(getState().collaboratorsReducer.pendingTripFetches).toBe(0);
  });

  it('failure clears and settles, pending balanced', async () => {
    axios.get.mockRejectedValue({ message: 'no', response: { status: 403 } });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 1 });
    await tick(); await tick();
    expect(getState().tripDetailReducer.currentTrip).toBeNull();
    expect(getState().tripDetailReducer.loading).toBe(false);
    expect(getState().collaboratorsReducer.pendingTripFetches).toBe(0);
  });

  it('current/past lists do not overwrite; empty clears', async () => {
    const current = deferred(); const past = deferred();
    axios.get.mockImplementation((url) =>
      url.includes('past') ? past.promise : current.promise);
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_TRIPS' });
    dispatch({ type: 'FETCH_PAST_TRIPS' });
    past.resolve({ data: { data: [{ trip_id: 9 }] } });
    await tick();
    current.resolve({ data: { data: [{ trip_id: 1 }] } });
    await tick(); await tick();
    expect(getState().trip.mode).toBe('past');
    expect(getState().trip.trips).toEqual([{ trip_id: 9 }]);
    axios.get.mockResolvedValue({ data: { data: [] } });
    dispatch({ type: 'FETCH_PAST_TRIPS' });
    await tick(); await tick();
    expect(getState().trip.trips).toEqual([]);
    expect(getState().trip.loading).toBe(false);
  });

  it('session invalidation rejects late same-trip result', async () => {
    const old = deferred();
    axios.get.mockImplementationOnce(() => old.promise)
      .mockResolvedValue({ data: { data: { trip_id: 1, trip_name: 'new' } } });
    const { dispatch, getState } = harness();
    dispatch({ type: 'SET_USER', payload: { id: 1 } });
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 1 });
    dispatch({ type: 'PROFILE_SESSION_MISMATCH' });
    dispatch({ type: 'SET_USER', payload: { id: 2 } });
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 1 });
    await tick(); await tick();
    old.resolve({ data: { data: { trip_id: 1, trip_name: 'old' } } });
    await tick(); await tick();
    expect(getState().tripDetailReducer.currentTrip.data.trip_name).toBe('new');
    expect(getState().collaboratorsReducer.pendingTripFetches).toBe(0);
  });
});

describe('F26/F27 mutation isolation', () => {
  it('delayed UPDATE_TRIP does not reclaim B', async () => {
    const put = deferred();
    axios.put.mockImplementation(() => put.promise);
    axios.get.mockImplementation((url) =>
      Promise.resolve({ data: { data: { trip_id: url.endsWith('/2') ? 2 : 1, trip_name: url } } }));
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 1 });
    await tick(); await tick();
    dispatch({ type: 'UPDATE_TRIP', payload: { trip_id: 1, trip_name: 'x' } });
    await tick();
    dispatch({ type: 'FETCH_TRIP_BY_ID', payload: 2 });
    await tick(); await tick();
    put.resolve({ data: { success: true, data: {} } });
    await tick(); await tick();
    expect(getState().tripDetailReducer.requestedTripId).toBe('2');
    expect(getState().collaboratorsReducer.pendingTripFetches).toBe(0);
  });

  it.each(['CREATE_TRIP', 'DELETE_TRIP'])('%s preserves past mode', async (type) => {
    const mutation = deferred();
    (type === 'CREATE_TRIP' ? axios.post : axios.delete).mockImplementation(() => mutation.promise);
    axios.get.mockResolvedValue({ data: { data: [{ trip_id: 9 }] } });
    const { dispatch, getState } = harness();
    dispatch({ type, payload: type === 'DELETE_TRIP' ? 1 : {} });
    await tick();
    dispatch({ type: 'FETCH_PAST_TRIPS' });
    await tick(); await tick();
    mutation.resolve({ data: {} });
    await tick(); await tick(); await tick();
    expect(getState().trip.mode).toBe('past');
  });
});
