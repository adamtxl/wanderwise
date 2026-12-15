import { put, takeLatest, select } from 'redux-saga/effects';

// WP-03H.1: combine direct itinerary coordinates with linked map
// coordinates (previously linked locations were discarded whenever
// any direct coordinate existed), deduplicated deterministically
// by itinerary and coordinate. Zero is a valid coordinate; only
// finite values pass. Empty results always dispatch, clearing
// prior trip coordinates and terminating loading.
function parseCoord(value, min, max) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= min && value <= max ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
  }
  return null;
}

function toLocation(row) {
  const latitude = parseCoord(row.latitude, -90, 90);
  const longitude = parseCoord(row.longitude, -180, 180);
  if (latitude === null || longitude === null) return null;
  return {
    latitude,
    longitude,
    title: row.title,
    itinerary_id: row.itinerary_id,
  };
}

export function combineLocations(itineraries, itinerariesWithMapItems) {
  const seen = new Set();
  const combined = [];
  for (const row of [...(itineraries || []), ...(itinerariesWithMapItems || [])]) {
    const location = toLocation(row);
    if (!location) continue;
    const key = `${location.itinerary_id}|${location.latitude}|${location.longitude}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(location);
  }
  return combined;
}

function* fetchLocations(action) {
  const tripId =
    action.type === 'FETCH_LOCATIONS'
      ? String(action.payload)
      : yield select((state) => state.location.tripId);
  if (!tripId) return;
  // F12: an old FETCH_LOCATIONS cannot reclaim ownership.
  const selected = yield select((state) => state.itineraries?.selectedTripId);
  if (selected != null && String(selected) !== tripId) return;
  try {
    const itinerariesState = yield select((state) => state.itineraries);
    // Only consume source arrays owned by the requested trip.
    const itineraries =
      String(itinerariesState.itinerariesTripId) === tripId
        ? itinerariesState.itineraries
        : [];
    const joined =
      String(itinerariesState.activeJoinedMapTripId) === tripId
        ? itinerariesState.itinerariesWithMapItems
        : [];
    yield put({
      type: 'SET_LOCATIONS',
      payload: {
        tripId,
        locations: combineLocations(itineraries, joined),
        sessionGeneration: yield select((s) => s.location.sessionGeneration),
      },
    });
  } catch (error) {
    yield put({
      type: 'LOCATIONS_ERROR',
      payload: {
        tripId,
        error: 'Failed to load locations',
        sessionGeneration: yield select((s) => s.location.sessionGeneration),
      },
    });
  }
}

function* locationsSaga() {
  // takeLatest: superseded computations cannot commit stale data.
  // Recompute when source data arrives after FETCH_LOCATIONS.
  yield takeLatest(
    ['FETCH_LOCATIONS', 'SET_ITINERARIES', 'SET_ITINERARIES_WITH_MAP_ITEMS'],
    fetchLocations
  );
}

export default locationsSaga;
