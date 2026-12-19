import axios from 'axios';
import { call, put, select, takeEvery, takeLatest } from 'redux-saga/effects';

const ctx = function* () {
  const s = yield select();
  const id = s.user?.id; const authed = s.user?.isAuthenticated && id != null && id !== '' && id !== 0;
  return { ownerId: authed ? id : null, sessionGeneration: s.userItems.sessionGeneration };
};
const valid = function* (c) {
  const s = yield select();
  return c.ownerId != null && s.user?.isAuthenticated && String(s.user?.id) === String(c.ownerId) && s.userItems.sessionGeneration === c.sessionGeneration;
};

function* admitFetch(action) {
  const c = yield* ctx();
  if (c.ownerId == null) return;
  if (action.meta?.ownerId == null || String(action.meta.ownerId) !== String(c.ownerId)) return;
  if (action.meta?.sessionGeneration !== c.sessionGeneration) return;
  yield put({ type: 'FETCH_USER_ITEMS_START', meta: { ownerId: String(c.ownerId) } });
}
function* fetchUserItems() {
  const c = yield* ctx();
  if (c.ownerId == null) return;
  const seq = (yield select()).userItems.requestSeq;
  const meta = { ownerId: String(c.ownerId), seq, sessionGeneration: c.sessionGeneration };
  try {
    const response = yield call(axios.get, '/api/user-items');
    yield put({ type: 'SET_USER_ITEMS', payload: response.data, meta });
  } catch (error) {
    yield put({ type: 'FETCH_USER_ITEMS_ERROR', payload: 'Failed to load library', meta });
  }
}
function* mutate(kind, action) {
  const c = yield* ctx();
  if (c.ownerId == null) return;
  try {
    if (kind === 'add') yield call(axios.post, '/api/user-items', action.payload);
    else if (kind === 'delete') yield call(axios.delete, `/api/user-items/${action.payload}`);
    else yield call(axios.put, `/api/user-items/${action.payload.item_id}`, action.payload);
    if (yield* valid(c)) yield put({ type: 'FETCH_USER_ITEMS', meta: { ownerId: String(c.ownerId), sessionGeneration: c.sessionGeneration } });
  } catch (error) {
    if (error.response?.status === 401 && kind === 'add' && (yield* valid(c))) {
      yield put({ type: 'LOGOUT' });
    }
  }
}
function* userItemsSaga() {
  yield takeEvery('FETCH_USER_ITEMS', admitFetch);
  yield takeLatest('FETCH_USER_ITEMS_START', fetchUserItems);
  yield takeEvery('ADD_USER_ITEM', (a) => mutate('add', a));
  yield takeEvery('DELETE_USER_ITEM', (a) => mutate('delete', a));
  yield takeEvery('UPDATE_USER_ITEM', (a) => mutate('update', a));
}
export default userItemsSaga;
