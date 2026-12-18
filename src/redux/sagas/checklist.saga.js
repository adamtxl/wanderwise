import axios from 'axios';
import { call, put, select, takeEvery, takeLatest } from 'redux-saga/effects';
function* context(tripId) {
  return yield select((s) => ({ generation: s.checklistReducer.sessionGeneration, tripId: tripId ?? s.checklistReducer.tripId }));
}
function* stillActive(ctx) {
  const c = yield select((s) => ({ generation: s.checklistReducer.sessionGeneration, tripId: s.checklistReducer.tripId }));
  if (c.generation !== ctx.generation) return false;
  if (ctx.tripId == null && c.tripId != null) return false;
  return c.tripId == null || String(c.tripId) === String(ctx.tripId);
}
function* fetchList(action) {
  const tripId = action.payload?.tripId ?? action.payload;
  const meta = yield select((s) => ({ tripId: String(tripId), seq: s.checklistReducer.requestSeq, sessionGeneration: s.checklistReducer.sessionGeneration }));
  try {
    const response = yield call(axios.get, `/api/checklist/${tripId}`);
    yield put({ type: 'SET_CHECKLIST', payload: response.data, meta });
  } catch (e) {
    yield put({ type: 'FETCH_CHECKLIST_ERROR', payload: 'Failed to load', meta });
  }
}
function* mutate(request, tripId) {
  const ctx = yield* context(tripId);
  try { yield call(request); } catch (e) { /* reconcile below */ }
  if (yield* stillActive(ctx)) {
    yield put({ type: 'FETCH_CHECKLIST', payload: ctx.tripId });
  }
}

function* addItem(a){ yield* mutate(()=>axios.post('/api/checklist',a.payload), a.payload.trip_id); }
function* updateItem(a){ yield* mutate(()=>axios.put(`/api/checklist/${a.payload.checklistId}`,a.payload.updatedItem), a.payload.updatedItem.trip_id); }
function* deleteItem(a){ yield* mutate(()=>axios.delete(`/api/checklist/${a.payload}`), a.trip_id); }
export default function* checklistSaga(){
  yield takeLatest('FETCH_CHECKLIST', fetchList);
  yield takeEvery('ADD_CHECKLIST_ITEM', addItem);
  yield takeEvery('UPDATE_CHECKLIST_ITEM', updateItem);
  yield takeEvery('DELETE_CHECKLIST_ITEM', deleteItem);
}
