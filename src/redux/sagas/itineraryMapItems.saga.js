import axios from 'axios';
import { put, takeEvery, call } from 'redux-saga/effects';

// Worker saga to fetch map items for a specific itinerary
function* fetchItineraryMapItems(action) {
  try {
    const response = yield call(axios.get, `/api/itinerary_map_items/${action.payload}`);
    yield put({ type: 'SET_ITINERARY_MAP_ITEMS', payload: response.data });
  } catch (error) {
    console.error('Error fetching itinerary map items:', error?.response?.status);
  }
}

// Worker saga to add a new map item to an itinerary
function* addItineraryMapItem(action) {
  try {
    yield call(axios.post, `/api/itinerary/${action.payload.itinerary_id}/map-items`, { map_item_id: action.payload.map_item_id });
    yield put({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: action.payload.itinerary_id });
  } catch (error) {
    console.error('Error adding itinerary map item:', error?.response?.status);
  }
}

// Worker saga to unlink a map item using the composite key
function* deleteItineraryMapItem(action) {
  try {
    const { itinerary_id, map_item_id } = action.payload;
    yield call(axios.delete, `/api/itinerary/${itinerary_id}/map-items/${map_item_id}`);
    yield put({ type: 'FETCH_ITINERARY_MAP_ITEMS', payload: itinerary_id });
  } catch (error) {
    console.error('Error deleting itinerary map item:', error?.response?.status);
  }
}

// Root saga for itinerary map items: sole watcher for these actions
// (WP-02G.2A consolidated duplicates from itinerary.saga.js, so one
// user action produces exactly one API request).
function* itineraryMapItemsSaga() {
  yield takeEvery('FETCH_ITINERARY_MAP_ITEMS', fetchItineraryMapItems);
  yield takeEvery('ADD_ITINERARY_MAP_ITEM', addItineraryMapItem);
  yield takeEvery('DELETE_ITINERARY_MAP_ITEM', deleteItineraryMapItem);
}

export default itineraryMapItemsSaga;
