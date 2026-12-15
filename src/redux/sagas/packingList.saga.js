import axios from 'axios';
import { call, put, select, takeEvery, takeLatest } from 'redux-saga/effects';
function* context(tripId) {
  return yield select((s) => ({ generation: s.packingList.sessionGeneration, tripId: tripId ?? s.packingList.tripId }));
}
function* stillActive(ctx) {
  const c = yield select((s) => ({ generation: s.packingList.sessionGeneration, tripId: s.packingList.tripId }));
  if (c.generation !== ctx.generation) return false;
  if (ctx.tripId == null && c.tripId != null) return false;
  return c.tripId == null || String(c.tripId) === String(ctx.tripId);
}
function* fetchList(action) {
  const tripId = action.payload?.tripId ?? action.payload;
  const meta = yield select((s) => ({ tripId: String(tripId), seq: s.packingList.requestSeq, sessionGeneration: s.packingList.sessionGeneration }));
  try {
    const response = yield call(axios.get, `/api/packing-list/itineraries/${tripId}`);
    yield put({ type: 'SET_PACKING_LIST', payload: response.data, meta });
  } catch (e) {
    yield put({ type: 'FETCH_PACKING_LIST_ERROR', payload: 'Failed to load', meta });
  }
}
function* mutate(request, tripId) {
  const ctx = yield* context(tripId);
  try { yield call(request); } catch (e) { /* reconcile below */ }
  if (yield* stillActive(ctx)) {
    yield put({ type: 'FETCH_PACKING_LIST', payload: { tripId: ctx.tripId } });
  }
}

function* addItem(a){ yield* mutate(()=>axios.post('/api/packing-list',a.payload), a.payload.trip_id); }
function* updateItem(a){ const {packinglist_id,item_name,quantity,packed,tripId}=a.payload;
  yield* mutate(()=>axios.put(`/api/packing-list/${packinglist_id}`,{item_name,quantity,packed,trip_id:tripId}), tripId); }
function* deleteItem(a){ yield* mutate(()=>axios.delete(`/api/packing-list/${a.payload.packinglist_id}`), a.payload.trip_id); }
export default function* packingListSaga(){
  yield takeLatest('FETCH_PACKING_LIST', fetchList);
  yield takeEvery('ADD_PACKING_LIST_ITEM', addItem);
  yield takeEvery('UPDATE_PACKING_LIST_ITEM', updateItem);
  yield takeEvery('DELETE_PACKING_LIST_ITEM', deleteItem);
}
