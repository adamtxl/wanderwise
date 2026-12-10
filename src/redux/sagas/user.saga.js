import axios from 'axios';
import { put, select, takeLatest } from 'redux-saga/effects';

function* fetchUser() {
  const { profile, user } = yield select();
  if (user.sessionClosed) return;
  const meta = { epoch: profile.epoch };

  try {
    const { data } = yield axios.get('/api/user', {
      headers: { 'Content-Type': 'application/json' },
      withCredentials: true,
    });
    if (user.expectedUsername && data?.username !== user.expectedUsername) {
      yield put({ type: 'LOGIN_FAILED_NO_CODE', meta });
      return;
    }
    yield put({ type: 'SET_USER', payload: data, meta });
  } catch (error) {
    // An anonymous startup 401 confirms the existing state. It must not
    // advance the generation captured by a registration already in flight.
    if (
      user.loading ||
      (error.response?.status === 401 && (user.isAuthenticated || user.expectedUsername))
    ) {
      yield put({ type: 'UNSET_USER', meta });
    }
  }
}

export default function* userSaga() {
  yield takeLatest('FETCH_USER', fetchUser);
}
