import axios from 'axios';
import { put, select, takeLatest } from 'redux-saga/effects';

const config = {
  headers: { 'Content-Type': 'application/json' },
  withCredentials: true,
};

function* changeSession(action) {
  const epoch = yield select((state) => state.profile.epoch);
  const meta = { epoch };
  if (action.type === 'LOGOUT') {
    try {
      yield axios.post('/api/user/logout', {}, config);
      yield put({ type: 'UNSET_USER', meta });
    } catch {
      // The server may still have the session. Ask it for the current user.
      yield put({ type: 'CHECK_SESSION', meta });
      if ((yield select((state) => state.profile.epoch)) === epoch) {
        yield put({ type: 'FETCH_USER' });
      }
    }
    return;
  }

  yield put({ type: 'CLEAR_LOGIN_ERROR' });
  const { username, password } = action.payload;
  try {
    yield axios.post('/api/user/login', { username, password }, config);
    if ((yield select((state) => state.profile.epoch)) !== epoch) return;
    yield put({ type: 'CHECK_SESSION', payload: { username }, meta });
    yield put({ type: 'FETCH_USER' });
  } catch (error) {
    const type = error.response?.status === 401 ? 'LOGIN_FAILED' : 'LOGIN_FAILED_NO_CODE';
    yield put({ type, meta });
  }
}

export default function* loginSaga() {
  yield takeLatest(['LOGIN', 'LOGOUT'], changeSession);
}
