/* WP-03H.4 packing/checklist isolation. */
import axios from 'axios';
import { runSaga, stdChannel } from 'redux-saga';
import { fork } from 'redux-saga/effects';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import checklistSaga from './checklist.saga';
import packingSaga from './packingList.saga';
import rootReducer from '../reducers/_root.reducer';
vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() } }));
const tick = () => new Promise((r) => setTimeout(r, 10));
const deferred = () => { let resolve; const promise = new Promise((res) => { resolve = res; }); return { promise, resolve }; };
function harness() {
  let state = rootReducer(undefined, { type: '@@INIT' });
  const channel = stdChannel();
  const dispatch = (a) => { state = rootReducer(state, a); channel.put(a); };
  runSaga({ channel, dispatch, getState: () => state }, function* root() {
    yield fork(packingSaga); yield fork(checklistSaga);
  });
  return { dispatch, getState: () => state };
}
beforeEach(() => vi.clearAllMocks());
describe('WP-03H.4', () => {
  it('packing A-B-A delayed original A rejected', async () => {
    const a1 = deferred();
    let n = 0;
    axios.get.mockImplementation(() => { n += 1; return n === 1 ? a1.promise : Promise.resolve({ data: [] }); });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_PACKING_LIST', payload: { tripId: 1 } });
    dispatch({ type: 'FETCH_PACKING_LIST', payload: { tripId: 2 } });
    await tick(); await tick();
    dispatch({ type: 'FETCH_PACKING_LIST', payload: { tripId: 1 } });
    await tick(); await tick();
    a1.resolve({ data: [{ item_name: 'old' }] });
    await tick();
    expect(getState().packingList.items).toEqual([]);
    expect(getState().packingList.tripId).toBe('1');
  });
  it('checklist failed add leaves no phantom, session clears', async () => {
    axios.get.mockResolvedValue({ data: [] });
    axios.post.mockRejectedValue({ response: { status: 500 } });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_CHECKLIST', payload: 1 });
    await tick(); await tick();
    dispatch({ type: 'ADD_CHECKLIST_ITEM', payload: { trip_id: 1, item_name: 'x' } });
    await tick(); await tick(); await tick();
    expect(getState().checklistReducer.items).toEqual([]);
    dispatch({ type: 'PROFILE_SESSION_MISMATCH' });
    expect(getState().checklistReducer.items).toEqual([]);
    expect(getState().packingList.items).toEqual([]);
  });
  it('delayed packing mutation does not supersede B', async () => {
    const mutation = deferred();
    axios.post.mockImplementation(() => mutation.promise);
    axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/2') ? [{ item_name: 'B' }] : [{ item_name: 'A' }] }));
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_PACKING_LIST', payload: { tripId: 1 } });
    await tick(); await tick();
    dispatch({ type: 'ADD_PACKING_LIST_ITEM', payload: { trip_id: 1, item_name: 'x' } });
    await tick();
    dispatch({ type: 'FETCH_PACKING_LIST', payload: { tripId: 2 } });
    await tick(); await tick();
    mutation.resolve({ data: {} });
    await tick(); await tick();
    expect(getState().packingList.items).toEqual([{ item_name: 'B' }]);
  });
});

describe('populated session invalidation', () => {
  it('clears populated packing and checklist', async () => {
    axios.get.mockResolvedValue({ data: [{ item_name: 'hat' }] });
    const { dispatch, getState } = harness();
    dispatch({ type: 'FETCH_PACKING_LIST', payload: { tripId: 1 } });
    dispatch({ type: 'FETCH_CHECKLIST', payload: 1 });
    await tick(); await tick();
    expect(getState().packingList.items).toHaveLength(1);
    expect(getState().checklistReducer.items).toHaveLength(1);
    dispatch({ type: 'LOGOUT' });
    expect(getState().packingList.items).toEqual([]);
    expect(getState().checklistReducer.items).toEqual([]);
  });
});
