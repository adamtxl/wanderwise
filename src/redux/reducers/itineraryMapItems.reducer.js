const initialState = {
  items: [],
};

const itineraryMapItemsReducer = (state = initialState, action) => {
  switch (action.type) {
    case 'SET_ITINERARY_MAP_ITEMS':
      return { ...state, items: action.payload };
    case 'LOGOUT':
    case 'UNSET_USER':
    case 'SESSION_ACCOUNT_CHANGED':
    case 'PROFILE_SESSION_MISMATCH':
    case 'LOGIN':
      return initialState;
    default:
      return state;
  }
};

export default itineraryMapItemsReducer;
