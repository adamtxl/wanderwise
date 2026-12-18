// WP-03H.4: packing owned by trip + request + session.
const initialState = { items: [], loading: false, error: null, tripId: null, requestSeq: 0, sessionGeneration: 0 };
const invalidating = new Set(['LOGOUT','UNSET_USER','SESSION_ACCOUNT_CHANGED','PROFILE_SESSION_MISMATCH','LOGIN']);
const reducer = (state = initialState, action) => {
  if (invalidating.has(action.type)) return { ...initialState, sessionGeneration: state.sessionGeneration + 1, requestSeq: state.requestSeq };
  switch (action.type) {
    case 'FETCH_PACKING_LIST': {
      const raw = action.payload?.tripId ?? action.payload;
      const tripId = String(raw);
      return { ...state, tripId, requestSeq: state.requestSeq + 1,
        items: state.tripId === tripId ? state.items : [], loading: true, error: null };
    }
    case 'SET_PACKING_LIST': {
      const m = action.meta || {};
      if (String(m.tripId) !== state.tripId || m.seq !== state.requestSeq || m.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, items: action.payload || [], loading: false, error: null };
    }
    case 'FETCH_PACKING_LIST_ERROR': {
      const m = action.meta || {};
      if (String(m.tripId) !== state.tripId || m.seq !== state.requestSeq || m.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, items: [], loading: false, error: action.payload };
    }
    default: return state;
  }
};
export default reducer;
