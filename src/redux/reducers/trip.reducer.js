// WP-03H.3: trip list keyed by query mode + request + session.
const initialState = {
  trips: [],
  loading: false,
  error: null,
  mode: null,
  requestSeq: 0,
  sessionGeneration: 0,
};
const invalidating = new Set([
  'LOGOUT','UNSET_USER','SESSION_ACCOUNT_CHANGED',
  'PROFILE_SESSION_MISMATCH','LOGIN',
]);
const tripReducer = (state = initialState, action) => {
  if (invalidating.has(action.type)) {
    return { ...initialState, sessionGeneration: state.sessionGeneration + 1, requestSeq: state.requestSeq };
  }
  switch (action.type) {
    case 'FETCH_TRIPS':
    case 'FETCH_PAST_TRIPS': {
      const mode = action.type === 'FETCH_TRIPS' ? 'current' : 'past';
      return {
        ...state,
        mode,
        requestSeq: state.requestSeq + 1,
        trips: state.mode === mode ? state.trips : [],
        loading: true,
        error: null,
      };
    }
    case 'SET_TRIPS': {
      const meta = action.meta || {};
      if (
        meta.mode !== state.mode ||
        meta.seq !== state.requestSeq ||
        meta.sessionGeneration !== state.sessionGeneration
      ) return state;
      return { ...state, trips: action.payload || [], loading: false, error: null };
    }
    case 'FETCH_TRIPS_ERROR': {
      const meta = action.meta || {};
      if (
        meta.mode !== state.mode ||
        meta.seq !== state.requestSeq ||
        meta.sessionGeneration !== state.sessionGeneration
      ) return state;
      return { ...state, trips: [], loading: false, error: action.payload };
    }
    default:
      return state;
  }
};
export default tripReducer;
