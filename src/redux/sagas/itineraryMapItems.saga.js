import axios from 'axios';
import { put, takeEvery, takeLatest, call, select } from 'redux-saga/effects';

// Worker saga to fetch map items for a specific itinerary
function* fetchItineraryMapItems(action) {
  try {
    const generation = yield select((s) => s.itineraries?.sessionGeneration ?? 0);
    const response = yield call(axios.get, `/api/itinerary_map_items/${action.payload}`);
    yield put({
      type: 'SET_ITINERARY_MAP_ITEMS',
      payload: response.data,
      meta: { sessionGeneration: generation },
    });
  } catch (error) {
    console.error('Error fetching itinerary map items:', error?.response?.status);
  }
}


// F24/F25: capture originating trip + session; guard refreshes and
// refresh joined trip map data on active-trip link/unlink success.
function* mutationContext(action) {
  return yield select((s) => ({
    generation: s.itineraries?.sessionGeneration ?? 0,
    tripId:
      action.payload?.trip_id ?? action.payload?.tripId ??
      s.itineraries?.selectedTripId ?? null,
  }));
}
function* refreshAfterMutation(ctx, itineraryId) {
  const current = yield select((s) => ({
    generation: s.itineraries?.sessionGeneration ?? 0,
    selected: s.itineraries?.selectedTripId ?? null,
  }));
  if (current.generation !== ctx.generation) return;
  if (ctx.tripId == null && current.selected != null) return;
  if (
    ctx.tripId != null && current.selected != null &&
    String(ctx.tripId) !== String(current.selected)
  ) return;
  yield put({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: itineraryId });
  const tripId = ctx.tripId;
  if (tripId != null) {
    yield put({ type: 'FETCH_ITINERARIES_WITH_MAP_ITEMS', payload: tripId });
  }
}

// Worker saga to add a new map item to an itinerary
function* addItineraryMapItem(action) {
  const ctx = yield* mutationContext(action);
  try {
    yield call(axios.post, `/api/itinerary/${action.payload.itinerary_id}/map-items`, { map_item_id: action.payload.map_item_id });
    yield* refreshAfterMutation(ctx, action.payload.itinerary_id);
  } catch (error) {
    console.error('Error adding itinerary map item:', error?.response?.status);
  }
}

// Worker saga to unlink a map item using the composite key
function* deleteItineraryMapItem(action) {
  const ctx = yield* mutationContext(action);
  try {
    const { itinerary_id, map_item_id } = action.payload;
    yield call(axios.delete, `/api/itinerary/${itinerary_id}/map-items/${map_item_id}`);
    yield* refreshAfterMutation(ctx, itinerary_id);
  } catch (error) {
    console.error('Error deleting itinerary map item:', error?.response?.status);
  }
}

// Root saga for itinerary map items: sole watcher for these actions
// (WP-02G.2A consolidated duplicates from itinerary.saga.js, so one
// user action produces exactly one API request).
function* itineraryMapItemsSaga() {
  yield takeLatest('FETCH_ITINERARY_MAP_ITEMS', fetchItineraryMapItems);
  yield takeEvery('ADD_ITINERARY_MAP_ITEM', addItineraryMapItem);
  yield takeEvery('DELETE_ITINERARY_MAP_ITEM', deleteItineraryMapItem);
}

export default itineraryMapItemsSaga;
