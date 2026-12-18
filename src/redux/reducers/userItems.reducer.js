// WP-03H.5B F45/F46: personal library owned by account + session + request.
const initialState = { items: [], ownerId: null, loading: false, error: null, loaded: false, requestSeq: 0, sessionGeneration: 0 };
const invalidating = new Set(['LOGOUT','UNSET_USER','SESSION_ACCOUNT_CHANGED','PROFILE_SESSION_MISMATCH','LOGIN','CHECK_SESSION','LOGIN_FAILED','LOGIN_FAILED_NO_CODE']);
const reducer = (state = initialState, action) => {
  if (invalidating.has(action.type)) return { ...initialState, sessionGeneration: state.sessionGeneration + 1, requestSeq: state.requestSeq };
  if (action.type === 'SET_USER' && (action.payload?.id == null || (state.ownerId != null && String(action.payload.id) !== String(state.ownerId)))) {
    return { ...initialState, sessionGeneration: state.sessionGeneration + 1, requestSeq: state.requestSeq };
  }
  switch (action.type) {
    case 'FETCH_USER_ITEMS_START': {
      const ownerId = action.meta?.ownerId;
      if (ownerId == null) return state;
      const sameOwner = state.ownerId != null && String(state.ownerId) === String(ownerId);
      return { ...state, ownerId: String(ownerId), requestSeq: state.requestSeq + 1, loading: true, error: null,
        items: sameOwner ? state.items : [], loaded: sameOwner ? state.loaded : false };
    }
    case 'SET_USER_ITEMS': {
      const m = action.meta || {};
      if (m.ownerId == null || String(m.ownerId) !== String(state.ownerId) || m.seq !== state.requestSeq || m.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, items: action.payload || [], loading: false, error: null, loaded: true };
    }
    case 'FETCH_USER_ITEMS_ERROR': {
      const m = action.meta || {};
      if (m.ownerId == null || String(m.ownerId) !== String(state.ownerId) || m.seq !== state.requestSeq || m.sessionGeneration !== state.sessionGeneration) return state;
      return { ...state, loading: false, error: action.payload || 'Failed to load library' };
    }
    default: return state;
  }
};
export default reducer;
