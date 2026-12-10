import axios from 'axios';
import { put, select, takeEvery, takeLatest } from 'redux-saga/effects';

import { isProfileReady, pendingProfileWrite } from '../reducers/profile.reducer';

const errorCodeFrom = (error) => {
  const code = error?.response?.data?.code;
  if (typeof code === 'string') return code;
  return error?.response?.status === 429 ? 'TOO_MANY_ATTEMPTS' : 'UNKNOWN';
};

function* failRequest(error, meta) {
  // Settle the write ticket even if a 401 also ends the current session.
  yield put({ type: 'SET_PROFILE_ERROR', payload: { code: errorCodeFrom(error) }, meta });
  if (error?.response?.status === 401) yield put({ type: 'UNSET_USER', meta });
}

let lastSeq = 0;

function* fetchProfile() {
  const { epoch, accountId } = yield select((state) => state.profile);
  if (accountId == null) return;
  const meta = { section: 'load', epoch, accountId, seq: ++lastSeq };
  yield put({ type: 'SET_PROFILE_STATUS', meta });
  try {
    const { data } = yield axios.get('/api/user/profile');
    yield put({ type: 'SET_PROFILE', payload: data, meta });
  } catch (error) {
    yield* failRequest(error, meta);
  }
}

function* saveProfile(section, action) {
  const { profile, user } = yield select();
  if (action.meta && action.meta.epoch !== profile.epoch) return;
  if (!isProfileReady(profile, user) || pendingProfileWrite(profile, section)) return;

  const { accountId, epoch } = profile;
  const meta = { section, epoch, accountId, seq: ++lastSeq };
  yield put({ type: 'SET_PROFILE_STATUS', meta });
  const current = yield select((state) => state.profile);
  if (current.pendingWrites[accountId]?.[section] !== meta.seq) return;
  try {
    if (current.epoch !== epoch) {
      yield put({ type: 'SET_PROFILE_ERROR', payload: { code: 'UNKNOWN' }, meta });
      return;
    }
    const { first_name, last_name, email, currentPassword } = action.payload;
    const config = { headers: { 'X-Expected-User-Id': String(accountId) } };
    const response =
      section === 'name'
        ? yield axios.put('/api/user/profile', { first_name, last_name }, config)
        : yield axios.put('/api/user/profile/email', { email, currentPassword }, config);
    yield put({ type: 'SET_PROFILE', payload: response.data, meta });
    if (
      response.data?.id === accountId &&
      (yield select((state) => state.profile.epoch)) === epoch
    ) {
      yield put({ type: 'FETCH_USER' });
    }
  } catch (error) {
    const currentEpoch = yield select((state) => state.profile.epoch);
    if (
      currentEpoch === epoch &&
      error?.response?.status === 412 &&
      errorCodeFrom(error) === 'ACCOUNT_CHANGED'
    ) {
      // Drop stale identity and drafts before releasing the ticket. A fresh
      // session read lets the mounted route load the authenticated profile.
      yield put({ type: 'PROFILE_SESSION_MISMATCH', meta });
      yield put({ type: 'SET_PROFILE_ERROR', payload: { code: 'ACCOUNT_CHANGED' }, meta });
      yield put({ type: 'FETCH_USER' });
    } else {
      yield* failRequest(error, meta);
    }
  } finally {
    const currentProfile = yield select((state) => state.profile);
    if (currentProfile.accountId === accountId && currentProfile.epoch !== epoch) {
      yield put({ type: 'FETCH_PROFILE' });
    }
  }
}

export default function* profileSaga() {
  yield takeLatest('FETCH_PROFILE', fetchProfile);
  // Dropping a duplicate must leave the worker that owns the HTTP write running.
  yield takeEvery('UPDATE_PROFILE_NAME', saveProfile, 'name');
  yield takeEvery('UPDATE_PROFILE_EMAIL', saveProfile, 'email');
}
