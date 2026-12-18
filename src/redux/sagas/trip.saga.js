// trips.saga.js

import axios from 'axios';
import { put, takeEvery, call, select } from 'redux-saga/effects';

// Worker saga to fetch all trips
function* fetchTrips() {
  const meta = yield select((s) => ({
    mode: 'current', seq: s.trip.requestSeq,
    sessionGeneration: s.trip.sessionGeneration,
  }));
  try {
    const response = yield call(axios.get, '/api/trips');
    yield put({ type: 'SET_TRIPS', payload: response.data.data, meta });
  } catch (error) {
    yield put({ type: 'FETCH_TRIPS_ERROR', payload: 'Failed to load trips', meta });
  }
}

function* fetchPastTrips() {
  const meta = yield select((s) => ({
    mode: 'past', seq: s.trip.requestSeq,
    sessionGeneration: s.trip.sessionGeneration,
  }));
  try {
    const response = yield call(axios.get, '/api/trips/past');
    yield put({ type: 'SET_TRIPS', payload: response.data.data, meta });
  } catch (error) {
    yield put({ type: 'FETCH_TRIPS_ERROR', payload: 'Failed to load trips', meta });
  }
}

// Worker saga to fetch a single trip by ID
function* fetchTripById(action) {
  // takeEvery retained: every started request always dispatches
  // SET or ERROR so collaborators.pendingTripFetches stays balanced.
  // Reducer rejects stale/session-obsolete results via meta.
  const meta = yield select((s) => ({
    tripId: String(action.payload),
    seq: s.tripDetailReducer.requestSeq,
    sessionGeneration: s.tripDetailReducer.sessionGeneration,
  }));
  try {
    const response = yield call(axios.get, `/api/trips/${action.payload}`);
    yield put({ type: 'SET_TRIP_BY_ID', payload: response.data, meta });
  } catch (error) {
    yield put({ type: 'FETCH_TRIP_BY_ID_ERROR', payload: error.message, meta });
  }
}

function* sessionGeneration() {
  return yield select((s) => s.trip.sessionGeneration);
}
function* createTrip(action) {
  const generation = yield* sessionGeneration();
  try {
    console.log('Saga: Creating a new trip with category...');
    yield call(axios.post, '/api/trips', action.payload); // payload should include category_id

    if ((yield* sessionGeneration()) === generation) {
      const mode = yield select((s) => s.trip.mode);
      yield put({ type: mode === 'past' ? 'FETCH_PAST_TRIPS' : 'FETCH_TRIPS' });
    }
  } catch (error) {
    console.error('Saga: Error creating a new trip', error?.response?.status);
  }
}

// In your saga file
function* updateTrip(action) {
  const generation = yield select((s) => s.tripDetailReducer.sessionGeneration);
  const tripId = action.payload?.trip_id;
  const stillActive = function* () {
    const current = yield select((s) => ({
      generation: s.tripDetailReducer.sessionGeneration,
      requested: s.tripDetailReducer.requestedTripId,
    }));
    return (
      current.generation === generation &&
      (current.requested == null || String(current.requested) === String(tripId))
    );
  };
  try {
    const { trip_id, ...updatedFields } = action.payload;
    const response = yield call(axios.put, `/api/trips/${trip_id}`, updatedFields);

    if (!(yield* stillActive())) return;
    if (response.data.success) {
      yield put({ type: 'UPDATE_TRIP_SUCCESS', payload: response.data.data });
      yield put({ type: 'FETCH_TRIP_BY_ID', payload: trip_id });
    } else {
      yield put({ type: 'UPDATE_TRIP_FAILURE', payload: response.data.message });
    }
  } catch (error) {
    if (yield* stillActive()) {
      yield put({ type: 'UPDATE_TRIP_FAILURE', payload: error.message });
    }
  }
}

// Worker Saga: will be fired on "DELETE_TRIP" actions
function* deleteTrip(action) {
  const generation = yield* sessionGeneration();
  try {
    yield call(axios.delete, `/api/trips/${action.payload}`);
    if ((yield* sessionGeneration()) === generation) {
      const mode = yield select((s) => s.trip.mode);
      yield put({ type: mode === 'past' ? 'FETCH_PAST_TRIPS' : 'FETCH_TRIPS' });
    }
  } catch (error) {
    console.log('Error with deleting trip:', error?.response?.status);
  }
}

// Watcher saga to trigger worker saga
function* tripsSaga() {
  yield takeEvery('FETCH_TRIPS', fetchTrips);
  yield takeEvery('FETCH_TRIP_BY_ID', fetchTripById);
  yield takeEvery('CREATE_TRIP', createTrip);
  yield takeEvery('UPDATE_TRIP', updateTrip);
  yield takeEvery('DELETE_TRIP', deleteTrip);
  yield takeEvery('FETCH_PAST_TRIPS', fetchPastTrips);
}

export default tripsSaga;
