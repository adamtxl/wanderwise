const initialState = {
  itineraries: [],
  itinerariesWithMapItems: [],
  itineraryMapItems: [], // new state for map items
  activeJoinedMapTripId: null, // WP-02G.2A F10: currently viewed trip
  itinerariesTripId: null, // WP-03H.1: owner of itineraries array
  selectedTripId: null, // F11: authoritative viewed trip
  sessionGeneration: 0, // F13: invalidates outstanding reads
};

const itineraryReducer = (state = initialState, action) => {
  switch (action.type) {
    case 'SET_ITINERARIES': {
      const meta = action.meta || {};
      if (
        String(meta.tripId) !== state.itinerariesTripId ||
        meta.sessionGeneration !== state.sessionGeneration
      ) return state;
      return { ...state, itineraries: action.payload.data || [] };
    }
    case 'FETCH_ITINERARIES': {
      const tripId = String(action.payload);
      return state.itinerariesTripId === tripId
        ? { ...state, selectedTripId: tripId }
        : { ...state, selectedTripId: tripId, itinerariesTripId: tripId, itineraries: [] };
    }
    case 'FETCH_ITINERARIES_WITH_MAP_ITEMS': {
      const tripId = String(action.payload);
      return state.activeJoinedMapTripId === tripId
        ? { ...state, selectedTripId: tripId }
        : {
            ...state,
            selectedTripId: tripId,
            activeJoinedMapTripId: tripId,
            itinerariesWithMapItems: [],
          };
    }
    case 'LOGOUT':
    case 'UNSET_USER':
    case 'SESSION_ACCOUNT_CHANGED':
    case 'PROFILE_SESSION_MISMATCH':
    case 'LOGIN':
      return { ...initialState, sessionGeneration: state.sessionGeneration + 1 };
    case 'SET_ITINERARIES_WITH_MAP_ITEMS': {
      const meta = action.meta || {};
      if (
        String(meta.tripId) !== state.activeJoinedMapTripId ||
        meta.sessionGeneration !== state.sessionGeneration
      ) return state;
      return { ...state, itinerariesWithMapItems: action.payload.data || [] };
    }
    case 'SET_ITINERARY_MAP_ITEMS': {
      const meta = action.meta || {};
      if (meta.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, itineraryMapItems: action.payload || [] };
    }
    case 'DELETE_ITINERARY_SUCCESS':
      return {
        ...state,
        itineraries: state.itineraries.filter(
          (itinerary) => itinerary.itinerary_id !== action.payload
        ),
        itinerariesWithMapItems: state.itinerariesWithMapItems.filter(
          (itinerary) => itinerary.itinerary_id !== action.payload
        ),
      };
    default:
      return state;
  }
};

export default itineraryReducer;
