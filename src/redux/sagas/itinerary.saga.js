import axios from 'axios';
import { put, takeEvery, takeLatest, call, select } from 'redux-saga/effects';

// WP-03H.1 F12/F13: capture session identity at request start and
// validate before committing. takeLatest cancels superseded reads;
// generation checks reject results across logout/account change.
function* sessionSnapshot() {
  return yield select((state) => ({
    generation: state.itineraries?.sessionGeneration ?? 0,
    epoch: state.profile?.epoch,
    userId: state.user?.id ?? null,
  }));
}

function* sessionStillValid(snapshot) {
  const current = yield* sessionSnapshot();
  return (
    current.generation === snapshot.generation &&
    current.epoch === snapshot.epoch &&
    String(current.userId) === String(snapshot.userId)
  );
}

function* isViewedTrip(tripId) {
  const selected = yield select((state) => state.itineraries?.selectedTripId);
  return selected == null || String(selected) === String(tripId);
}

function* fetchItineraries(action) {
  const snapshot = yield* sessionSnapshot();
  try {
    const response = yield axios.get(`/api/itinerary/${action.payload}/itineraries`);
    if (!(yield* sessionStillValid(snapshot))) return;
    yield put({
      type: 'SET_ITINERARIES',
      payload: response.data,
      meta: { tripId: String(action.payload), sessionGeneration: snapshot.generation },
    });
    if (yield* isViewedTrip(action.payload)) {
      yield put({ type: 'FETCH_LOCATIONS', payload: action.payload });
    }
  } catch (error) {
    console.log('Error fetching itineraries', error?.response?.status);
    if ((yield* sessionStillValid(snapshot)) && (yield* isViewedTrip(action.payload))) {
      yield put({ type: 'FETCH_LOCATIONS', payload: action.payload });
    }
  }
}

function* addItinerary(action) {
  const snapshot = yield* sessionSnapshot();
  try {
    const response = yield call(
      axios.post,
      `/api/itinerary/${action.payload.tripId}/itineraries`,
      action.payload.itinerary
    );
    const newItineraryId = response.data?.data?.itinerary_id || response.data?.id;

    // F14: ordinary refresh guarded like joined refresh.
    if (
      (yield* sessionStillValid(snapshot)) &&
      (yield* isViewedTrip(action.payload.tripId))
    ) {
      yield put({ type: 'FETCH_ITINERARIES', payload: action.payload.tripId });
    }

    const mapItemId = action.payload.itinerary?.map_item_id;
    if (newItineraryId && mapItemId && (yield* sessionStillValid(snapshot))) {
      yield call(axios.post, `/api/itinerary/${newItineraryId}/map-items`, {
        map_item_id: mapItemId,
      });
      if (
        (yield* sessionStillValid(snapshot)) &&
        (yield* isViewedTrip(action.payload.tripId))
      ) {
        yield put({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: newItineraryId });
      }
    }
    if (
      (yield* sessionStillValid(snapshot)) &&
      (yield* isViewedTrip(action.payload.tripId))
    ) {
      yield put({
        type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS',
        payload: action.payload.tripId,
      });
    }
  } catch (error) {
    console.log('Error with adding itinerary:', error?.response?.status);
  }
}

function* updateItinerary(action) {
  const snapshot = yield* sessionSnapshot();
  try {
    const { itinerary_id, day, activity, location, notes, latitude, longitude } =
      action.payload;
    yield axios.put(`/api/itinerary/${action.payload.itinerary_id}`, {
      itinerary_id,
      day,
      activity,
      location,
      notes,
      latitude,
      longitude,
    });
    if (
      (yield* sessionStillValid(snapshot)) &&
      (yield* isViewedTrip(action.payload.trip_id))
    ) {
      yield put({ type: 'FETCH_ITINERARIES', payload: action.payload.trip_id });
    }
  } catch (error) {
    console.log('Error with updating itinerary:', error?.response?.status);
  }
}

function* fetchItinerariesWithMapItems(action) {
  const snapshot = yield* sessionSnapshot();
  try {
    const response = yield axios.get(
      `/api/trips/${action.payload}/itineraries-with-map-items`
    );
    if (!(yield* sessionStillValid(snapshot))) return;
    yield put({
      type: 'SET_ITINERARIES_WITH_MAP_ITEMS',
      payload: response.data,
      meta: { tripId: String(action.payload), sessionGeneration: snapshot.generation },
    });
  } catch (error) {
    console.log('Error fetching itineraries with map items', error?.response?.status);
    if (
      (yield* sessionStillValid(snapshot)) &&
      (yield* isViewedTrip(action.payload))
    ) {
      yield put({ type: 'FETCH_LOCATIONS', payload: action.payload });
    }
  }
}

function* deleteItinerary(action) {
  const snapshot = yield* sessionSnapshot();
  try {
    const { itineraryId, tripId } = action.payload;
    yield call(axios.delete, `/api/itinerary/${itineraryId}`);
    if (!(yield* sessionStillValid(snapshot))) return;
    yield put({ type: 'DELETE_ITINERARY_SUCCESS', payload: itineraryId });
    if (yield* isViewedTrip(tripId)) {
      yield put({ type: 'FETCH_ITINERARIES', payload: tripId });
      yield put({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: tripId });
    }
  } catch (error) {
    console.error('Delete itinerary failed', error?.response?.status);
  }
}

function* itinerarySaga() {
  // Reads takeLatest; mutations takeEvery, never cancelled.
  yield takeLatest('FETCH_ITINERARIES', fetchItineraries);
  yield takeEvery('ADD_ITINERARY', addItinerary);
  yield takeEvery('UPDATE_ITINERARY', updateItinerary);
  yield takeEvery('DELETE_ITINERARY', deleteItinerary);
  yield takeLatest('FETCH_ITINERARIES_WITH_MAP_ITEMS', fetchItinerariesWithMapItems);
}

export default itinerarySaga;
