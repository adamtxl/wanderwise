// WP-03H.1: location state is owned by an explicit trip.
// Results for any other trip are ignored, empty results clear
// prior coordinates, and logout/account change clears state.
const initialState = {
  locations: [],
  loading: false,
  error: null,
  tripId: null,
  sessionGeneration: 0,
};

const locationReducer = (state = initialState, action) => {
  switch (action.type) {
    case 'FETCH_ITINERARIES':
    case 'FETCH_ITINERARIES_WITH_MAP_ITEMS':
    case 'FETCH_LOCATIONS': {
      const tripId = String(action.payload);
      return {
        ...state,
        tripId,
        locations: state.tripId === tripId ? state.locations : [],
        loading: true,
        error: null,
      };
    }
    case 'SET_LOCATIONS': {
      const { tripId, locations } = action.payload || {};
      if (String(tripId) !== state.tripId || action.payload.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, locations: locations || [], loading: false, error: null };
    }
    case 'LOCATIONS_ERROR': {
      const { tripId, error } = action.payload || {};
      if (String(tripId) !== state.tripId || action.payload.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, locations: [], error, loading: false };
    }
    case 'LOGOUT':
    case 'UNSET_USER':
    case 'SESSION_ACCOUNT_CHANGED':
    case 'PROFILE_SESSION_MISMATCH':
    case 'LOGIN':
      return { ...initialState, sessionGeneration: state.sessionGeneration + 1 };
    default:
      return state;
  }
};

export default locationReducer;
