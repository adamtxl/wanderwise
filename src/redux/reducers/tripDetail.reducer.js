// WP-03H.3: currentTrip owned by requested trip + request + session.
const initialState = {
  currentTrip: null,
  loading: false,
  error: null,
  requestedTripId: null,
  requestSeq: 0,
  sessionGeneration: 0,
};
const invalidating = new Set([
  'LOGOUT','UNSET_USER','SESSION_ACCOUNT_CHANGED',
  'PROFILE_SESSION_MISMATCH','LOGIN',
]);
const tripDetailReducer = (state = initialState, action) => {
  if (invalidating.has(action.type)) {
    return { ...initialState, sessionGeneration: state.sessionGeneration + 1, requestSeq: state.requestSeq };
  }
  switch (action.type) {
    case 'FETCH_TRIP_BY_ID': {
      const tripId = String(action.payload);
      return {
        ...state,
        requestedTripId: tripId,
        requestSeq: state.requestSeq + 1,
        currentTrip:
          state.requestedTripId === tripId ? state.currentTrip : null,
        loading: true,
        error: null,
      };
    }
    case 'SET_TRIP_BY_ID': {
      const meta = action.meta || {};
      if (
        String(meta.tripId) !== state.requestedTripId ||
        meta.seq !== state.requestSeq ||
        meta.sessionGeneration !== state.sessionGeneration
      ) return state;
      return { ...state, currentTrip: action.payload, loading: false, error: null };
    }
    case 'FETCH_TRIP_BY_ID_ERROR': {
      const meta = action.meta || {};
      if (
        String(meta.tripId) !== state.requestedTripId ||
        meta.seq !== state.requestSeq ||
        meta.sessionGeneration !== state.sessionGeneration
      ) return state;
      return { ...state, currentTrip: null, loading: false, error: action.payload };
    }
    default:
      return state;
  }
};
export default tripDetailReducer;
