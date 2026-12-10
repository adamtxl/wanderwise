import axios from 'axios';
import { call, delay, put, select, takeEvery, takeLatest } from 'redux-saga/effects';

import {
  ADD_COLLABORATOR,
  ADD_COLLABORATOR_FAILURE,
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
  try {
    const response = yield call(axios.get, `/api/collaborators/${tripId}`);
    const { owner, collaborators, isOwner } = response.data;
    yield put({
      type: FETCH_COLLABORATORS_SUCCESS,
      payload: { tripId, owner, collaborators, isOwner },
    });
  } catch (error) {
    yield put({
      type: FETCH_COLLABORATORS_FAILURE,
      payload: { tripId, error: errorMessage(error, 'Could not load collaborators.') },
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

export function* removeCollaborator(pendingRemovals, action) {
  const { tripId, userId } = action.payload;
  const key = String(tripId);
  if (pendingRemovals.has(key)) return;
  pendingRemovals.set(key, userId);
  try {
    yield put({ type: REMOVE_COLLABORATOR_STARTED, payload: { tripId, userId } });
    yield call(axios.delete, `/api/collaborators/${tripId}/${userId}`);
    yield put({ type: REMOVE_COLLABORATOR_SUCCESS, payload: { tripId, userId } });
  } catch (error) {
    yield put({
      type: REMOVE_COLLABORATOR_FAILURE,
      payload: { tripId, userId, error: errorMessage(error, 'Could not remove collaborator.') },
    });
  } finally {
    pendingRemovals.delete(key);
  }
}

function* refreshSearch({ payload }) {
  const { tripId, searchQuery } = yield select(selectPanel);
  if (sameTrip(tripId, payload.tripId) && isSearchableQuery(searchQuery)) {
    yield put({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId, query: searchQuery } });
  }
}

// Returning to a trip resets the panel, but its DELETE can still be in flight.
function* restorePendingRemoval(pendingRemovals, { payload }) {
  const tripId = payload?.tripId;
  const userId = pendingRemovals.get(String(tripId));
  if (userId !== undefined) {
    yield put({ type: REMOVE_COLLABORATOR_STARTED, payload: { tripId, userId } });
  }
}

function* collaboratorsSaga() {
  const pendingRemovals = new Map();
  yield takeLatest(FETCH_COLLABORATORS, fetchCollaborators);
  yield takeLatest([SEARCH_COLLABORATOR_USERS, COLLABORATORS_RESET], searchUsers);
  yield takeEvery(ADD_COLLABORATOR, addCollaborator);
  yield takeEvery(REMOVE_COLLABORATOR, removeCollaborator, pendingRemovals);
  yield takeEvery(COLLABORATORS_RESET, restorePendingRemoval, pendingRemovals);
  yield takeEvery([ADD_COLLABORATOR_SUCCESS, REMOVE_COLLABORATOR_SUCCESS], refreshSearch);
}

export default collaboratorsSaga;
