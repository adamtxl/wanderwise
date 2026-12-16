import axios from 'axios';
import { put, takeEvery, takeLatest, call, select } from 'redux-saga/effects';

// Worker Saga: will be fired on "FETCH_ITINERARIES" actions
function* fetchItineraries(action) {
  try {
    const response = yield axios.get(`/api/itinerary/${action.payload}/itineraries`);
    yield put({ type: 'SET_ITINERARIES', payload: response.data });
    yield put({ type: 'FETCH_LOCATIONS', payload: action.payload }); // Fetch locations after itineraries
  } catch (error) {
    console.log('Error fetching itineraries', error?.response?.status);
  }
}
function* addItinerary(action) {
  try {
    const response = yield call(
      axios.post,
      `/api/itinerary/${action.payload.tripId}/itineraries`,
      action.payload.itinerary
    );
    const newItineraryId = response.data?.data?.itinerary_id || response.data?.id;

    yield put({ type: 'FETCH_ITINERARIES', payload: action.payload.tripId });

    // WP-02G.2A F8: saga is the authoritative owner of linking.
    // Confirm the link before refreshing trip-level joined map
    // data, so the refresh cannot store stale pre-link data.
    const mapItemId = action.payload.itinerary?.map_item_id;
    if (newItineraryId && mapItemId) {
      yield call(axios.post, `/api/itinerary/${newItineraryId}/map-items`, {
        map_item_id: mapItemId,
      });
      yield put({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: newItineraryId });
    }
    // WP-02G.2A F10: only refresh joined-map data if this trip is
    // still the viewed one. The mutation above always completes;
    // navigating away suppresses only the refresh dispatch, so it
    // cannot supersede the destination trip via takeLatest.
    const activeTripId = yield select(
      (state) => state.itineraries?.activeJoinedMapTripId
    );
    if (activeTripId == null || String(activeTripId) === String(action.payload.tripId)) {
      yield put({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: action.payload.tripId });
    }
  } catch (error) {
    console.log('Error with adding itinerary:', error?.response?.status);
  }
}

// Worker Saga: will be fired on "UPDATE_ITINERARY" actions
function* updateItinerary(action) {
  try {
    const { itinerary_id, day, activity, location, notes, latitude, longitude } = action.payload;

    yield axios.put(`/api/itinerary/${action.payload.itinerary_id}`, {
      itinerary_id,
      day,
      activity,
      location,
      notes,
      latitude,
      longitude,
    });
    yield put({ type: 'FETCH_ITINERARIES', payload: action.payload.trip_id });
  } catch (error) {
    console.log('Error with updating itinerary:', error?.response?.status);
  }
}

function* fetchItinerariesWithMapItems(action) {
  try {
    const response = yield axios.get(`/api/trips/${action.payload}/itineraries-with-map-items`);
    yield put({ type: 'SET_ITINERARIES_WITH_MAP_ITEMS', payload: response.data });
  } catch (error) {
    console.log('Error fetching itineraries with map items', error?.response?.status);
  }
}

// Worker Saga: will be fired on "DELETE_ITINERARY" actions
function* deleteItinerary(action) {
  try {
    const { itineraryId, tripId } = action.payload; // Corrected destructuring
    yield call(axios.delete, `/api/itinerary/${itineraryId}`);
    yield put({ type: 'DELETE_ITINERARY_SUCCESS', payload: itineraryId });
    yield put({ type: 'FETCH_ITINERARIES', payload: tripId });
  } catch (error) {
    console.error('Delete itinerary failed', error?.response?.status);
  }
}

function* itinerarySaga() {
  yield takeEvery('FETCH_ITINERARIES', fetchItineraries);
  yield takeEvery('ADD_ITINERARY', addItinerary);
  yield takeEvery('UPDATE_ITINERARY', updateItinerary);
  yield takeEvery('DELETE_ITINERARY', deleteItinerary);
  // WP-02G.2A F9: read-only joined-map fetch uses takeLatest so a
  // superseded request (same trip or after navigation) can never
  // commit stale results over a newer response. Mutations remain
  // takeEvery and are never cancelled by this watcher.
  yield takeLatest('FETCH_ITINERARIES_WITH_MAP_ITEMS', fetchItinerariesWithMapItems);

}

export default itinerarySaga;
