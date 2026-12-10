// trips.saga.js

import axios from 'axios';
import { put, takeEvery, call } from 'redux-saga/effects';

// Worker saga to fetch all trips
function* fetchTrips() {
  try {
    console.log('Saga: Fetching trips...');
    const response = yield call(axios.get, '/api/trips');

    yield put({ type: 'SET_TRIPS', payload: response.data.data });
  } catch (error) {
    console.error('Saga: Error fetching trips', error?.response?.status);
  }
}

function* fetchPastTrips() {
  try {
    console.log('Saga: Fetching Past trips...');
    const response = yield call(axios.get, '/api/trips/past');

    yield put({ type: 'SET_TRIPS', payload: response.data.data });
  } catch (error) {
    console.error('Saga: Error fetching trips', error?.response?.status);
  }
}

// Worker saga to fetch a single trip by ID
function* fetchTripById(action) {
  try {
    const response = yield call(axios.get, `/api/trips/${action.payload}`);

    yield put({ type: 'SET_TRIP_BY_ID', payload: response.data });
  } catch (error) {
    console.error('Error fetching trip details:', error?.response?.status);
    yield put({ type: 'FETCH_TRIP_BY_ID_ERROR', payload: error.message });
  }
}

function* createTrip(action) {
  try {
    console.log('Saga: Creating a new trip with category...');
    yield call(axios.post, '/api/trips', action.payload); // payload should include category_id

    yield put({ type: 'FETCH_TRIPS' }); // Fetch trips again after creating a new one
  } catch (error) {
    console.error('Saga: Error creating a new trip', error?.response?.status);
  }
}

// In your saga file
function* updateTrip(action) {
  try {
    const { trip_id, ...updatedFields } = action.payload;
    const response = yield call(axios.put, `/api/trips/${trip_id}`, updatedFields);

    if (response.data.success) {
      yield put({ type: 'UPDATE_TRIP_SUCCESS', payload: response.data.data });
      // Optionally, fetch the updated trip to refresh data
      yield put({ type: 'FETCH_TRIP_BY_ID', payload: trip_id });
    } else {
      yield put({ type: 'UPDATE_TRIP_FAILURE', payload: response.data.message });
    }
  } catch (error) {
    console.error('Error in updateTrip saga:', error?.response?.status);
    yield put({ type: 'UPDATE_TRIP_FAILURE', payload: error.message });
  }
}

// Worker Saga: will be fired on "DELETE_TRIP" actions
function* deleteTrip(action) {
  try {
    yield call(axios.delete, `/api/trips/${action.payload}`);
    yield put({ type: 'FETCH_TRIPS' });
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
