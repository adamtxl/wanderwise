import axios from 'axios';
import { call, delay, put, select, takeEvery, takeLatest } from 'redux-saga/effects';

import {
  ADD_COLLABORATOR,
  ADD_COLLABORATOR_FAILURE,
  ADD_COLLABORATOR_STARTED,
  ADD_COLLABORATOR_SUCCESS,
  COLLABORATORS_RESET,
  FETCH_COLLABORATORS,
  FETCH_COLLABORATORS_FAILURE,
  FETCH_COLLABORATORS_SUCCESS,
  isSearchableQuery,
  REMOVE_COLLABORATOR,
  REMOVE_COLLABORATOR_FAILURE,
  REMOVE_COLLABORATOR_STARTED,
  REMOVE_COLLABORATOR_SUCCESS,
  sameTrip,
  SEARCH_COLLABORATOR_USERS,
  SEARCH_COLLABORATOR_USERS_FAILURE,
  SEARCH_COLLABORATOR_USERS_SUCCESS,
} from '../reducers/collaborators.reducer';

export const SEARCH_DEBOUNCE_MS = 300;

const selectPanel = (state) => state.collaboratorsReducer;

const errorMessage = (error, fallback) => error?.response?.data?.message || fallback;

// Every success/failure carries the tripId (and query, for search) so the
// reducer can drop responses that no longer match what's on screen.
export function* fetchCollaborators(action) {
  const { tripId } = action.payload;
  const { membershipVersion } = yield select(selectPanel);
  try {
    const response = yield call(axios.get, `/api/collaborators/${tripId}`);
    const { owner, collaborators, isOwner } = response.data;
    yield put({
      type: FETCH_COLLABORATORS_SUCCESS,
      payload: { tripId, membershipVersion, owner, collaborators, isOwner },
    });
  } catch (error) {
    yield put({
      type: FETCH_COLLABORATORS_FAILURE,
      payload: {
        tripId,
        membershipVersion,
        error: errorMessage(error, 'Could not load collaborators.'),
      },
    });
  }
}

// Debounced by takeLatest + delay: a newer keystroke cancels this task while
// it is still waiting, so only the last query is sent.
export function* searchUsers(action) {
  const { tripId, query } = action.payload || {};
  if (!isSearchableQuery(query)) return;

  const { membershipVersion } = yield select(selectPanel);
  yield delay(SEARCH_DEBOUNCE_MS);
  try {
    const response = yield call(axios.get, `/api/collaborators/${tripId}/search`, {
      params: { q: query.trim() },
    });
    yield put({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId, query, membershipVersion, results: response.data },
    });
  } catch (error) {
    yield put({
      type: SEARCH_COLLABORATOR_USERS_FAILURE,
      payload: {
        tripId,
        query,
        membershipVersion,
        error: errorMessage(error, 'Could not search users.'),
      },
    });
  }
}

export function* addCollaborator(action) {
  const { tripId, userId } = action.payload;
  try {
    const response = yield call(axios.post, `/api/collaborators/${tripId}`, { userId });
    yield put({ type: ADD_COLLABORATOR_SUCCESS, payload: { tripId, user: response.data } });
  } catch (error) {
    yield put({
      type: ADD_COLLABORATOR_FAILURE,
      payload: { tripId, userId, error: errorMessage(error, 'Could not add collaborator.') },
    });
  }
}

export function* removeCollaborator(action) {
  const { tripId, userId } = action.payload;
  try {
    yield call(axios.delete, `/api/collaborators/${tripId}/${userId}`);
    yield put({ type: REMOVE_COLLABORATOR_SUCCESS, payload: { tripId, userId } });
  } catch (error) {
    yield put({
      type: REMOVE_COLLABORATOR_FAILURE,
      payload: { tripId, userId, error: errorMessage(error, 'Could not remove collaborator.') },
    });
  }
}

function* refreshAfterMutation({ payload }) {
  const { tripId, searchQuery, listStatus } = yield select(selectPanel);
  if (!sameTrip(tripId, payload.tripId)) return;
  // The mutation updates a loaded list locally. A pending read used the
  // previous version, and its replacement must also retrieve the owner.
  if (listStatus === 'loading' || listStatus === 'error') {
    yield put({ type: FETCH_COLLABORATORS, payload: { tripId } });
  }
  if (isSearchableQuery(searchQuery)) {
    yield put({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId, query: searchQuery } });
  }
}

// A trip can have one add and one removal in flight. Each survives navigation.
function* watchMutation(requestType, startedType, worker) {
  const pending = new Map();
  yield takeEvery(requestType, function* start(action) {
    const { tripId, userId } = action.payload;
    const key = String(tripId);
    if (pending.has(key)) return;
    pending.set(key, userId);
    try {
      yield put({ type: startedType, payload: { tripId, userId } });
      yield call(worker, action);
    } finally {
      pending.delete(key);
    }
  });
  yield takeEvery(COLLABORATORS_RESET, function* restore({ payload }) {
    const tripId = payload?.tripId;
    const userId = pending.get(String(tripId));
    if (userId !== undefined) {
      yield put({ type: startedType, payload: { tripId, userId } });
    }
  });
}

function* collaboratorsSaga() {
  yield takeLatest(FETCH_COLLABORATORS, fetchCollaborators);
  yield takeLatest([SEARCH_COLLABORATOR_USERS, COLLABORATORS_RESET], searchUsers);
  yield* watchMutation(ADD_COLLABORATOR, ADD_COLLABORATOR_STARTED, addCollaborator);
  yield* watchMutation(REMOVE_COLLABORATOR, REMOVE_COLLABORATOR_STARTED, removeCollaborator);
  yield takeEvery([ADD_COLLABORATOR_SUCCESS, REMOVE_COLLABORATOR_SUCCESS], refreshAfterMutation);
}

export default collaboratorsSaga;
