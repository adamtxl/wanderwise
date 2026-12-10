const initialState = {
  currentTrip: null,
  loading: false,
  error: null,
};

const tripDetailReducer = (state = initialState, action) => {
  switch (action.type) {
    case 'SET_TRIP_BY_ID':
      return { ...state, currentTrip: action.payload };
    default:
      return state;
  }
};

export default tripDetailReducer;
