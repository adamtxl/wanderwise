const initialState = {
  itineraries: [],
  itinerariesWithMapItems: [],
  itineraryMapItems: [], // new state for map items
  activeJoinedMapTripId: null, // WP-02G.2A F10: currently viewed trip
};

const itineraryReducer = (state = initialState, action) => {
  switch (action.type) {
    case 'SET_ITINERARIES':
      return { ...state, itineraries: action.payload.data || [] };
    case 'FETCH_ITINERARIES_WITH_MAP_ITEMS':
      return { ...state, activeJoinedMapTripId: String(action.payload) };
    case 'SET_ITINERARIES_WITH_MAP_ITEMS':
      return { ...state, itinerariesWithMapItems: action.payload.data || [] };
    case 'SET_ITINERARY_MAP_ITEMS':
      return { ...state, itineraryMapItems: action.payload || [] };
    case 'DELETE_ITINERARY_SUCCESS':
      return {
        ...state,
        itineraries: state.itineraries.filter(
          (itinerary) => itinerary.itinerary_id !== action.payload
        ),
      };
    default:
      return state;
  }
};

export default itineraryReducer;
