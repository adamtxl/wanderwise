// List and search responses belong to the visit and membership they read.

export const COLLABORATORS_RESET = 'COLLABORATORS_RESET';
export const FETCH_COLLABORATORS = 'FETCH_COLLABORATORS';
export const FETCH_COLLABORATORS_SUCCESS = 'FETCH_COLLABORATORS_SUCCESS';
export const FETCH_COLLABORATORS_FAILURE = 'FETCH_COLLABORATORS_FAILURE';
export const SEARCH_COLLABORATOR_USERS = 'SEARCH_COLLABORATOR_USERS';
export const SEARCH_COLLABORATOR_USERS_SUCCESS = 'SEARCH_COLLABORATOR_USERS_SUCCESS';
export const SEARCH_COLLABORATOR_USERS_FAILURE = 'SEARCH_COLLABORATOR_USERS_FAILURE';
export const ADD_COLLABORATOR = 'ADD_COLLABORATOR';
export const ADD_COLLABORATOR_STARTED = 'ADD_COLLABORATOR_STARTED';
export const ADD_COLLABORATOR_SUCCESS = 'ADD_COLLABORATOR_SUCCESS';
export const ADD_COLLABORATOR_FAILURE = 'ADD_COLLABORATOR_FAILURE';
export const REMOVE_COLLABORATOR = 'REMOVE_COLLABORATOR';
export const REMOVE_COLLABORATOR_STARTED = 'REMOVE_COLLABORATOR_STARTED';
export const REMOVE_COLLABORATOR_SUCCESS = 'REMOVE_COLLABORATOR_SUCCESS';
export const REMOVE_COLLABORATOR_FAILURE = 'REMOVE_COLLABORATOR_FAILURE';

export const SEARCH_MIN_LENGTH = 3;
export const SEARCH_MAX_LENGTH = 50;

// Statuses: 'idle' | 'loading' | 'success' | 'error'
export const initialState = {
  tripId: null,
  pendingTripFetches: 0,
  membershipVersion: 0,
  owner: null,
  collaborators: [],
  isOwner: false,
  listStatus: 'idle',
  listError: null,
  searchQuery: '',
  searchResults: [],
  searchStatus: 'idle',
  searchError: null,
  addStatus: 'idle',
  addError: null,
  addingUserId: null,
  addedUser: null,
  removeStatus: 'idle',
  removeError: null,
  removingUserId: null,
};

export const isSearchableQuery = (query) => {
  const length = String(query || '').trim().length;
  return length >= SEARCH_MIN_LENGTH && length <= SEARCH_MAX_LENGTH;
};

export const sameTrip = (a, b) => a != null && b != null && String(a) === String(b);

const byUsername = (a, b) => String(a.username).localeCompare(String(b.username));

// A membership change invalidates even an in-flight response for the same query.
const invalidateSearch = (state) => ({
  membershipVersion: state.membershipVersion + 1,
  searchResults: [],
  searchStatus: isSearchableQuery(state.searchQuery) ? 'loading' : 'idle',
  searchError: null,
});

const matchesMembership = (state, payload) =>
  sameTrip(state.tripId, payload.tripId) && payload.membershipVersion === state.membershipVersion;

const matchesSearch = (state, payload) =>
  matchesMembership(state, payload) && payload.query === state.searchQuery;

const resetPanel = (state, tripId) => ({
  ...initialState,
  tripId,
  pendingTripFetches: state.pendingTripFetches,
  // A previous visit to this same trip must never share the new visit's version.
  membershipVersion: state.membershipVersion + 1,
});

const collaboratorsReducer = (state = initialState, action) => {
  const payload = action.payload || {};

  switch (action.type) {
    // tripDetailReducer retains cached data during FETCH_TRIP_BY_ID. Count
    // outstanding requests across panel resets so delete waits for every response.
    case 'FETCH_TRIP_BY_ID':
      return { ...state, pendingTripFetches: state.pendingTripFetches + 1 };
    case 'SET_TRIP_BY_ID':
    case 'FETCH_TRIP_BY_ID_ERROR':
      return { ...state, pendingTripFetches: Math.max(0, state.pendingTripFetches - 1) };

    case COLLABORATORS_RESET:
      return resetPanel(state, payload.tripId ?? null);

    case FETCH_COLLABORATORS:
      // A fetch for another trip starts that trip from a clean slate.
      if (!sameTrip(payload.tripId, state.tripId)) {
        return { ...resetPanel(state, payload.tripId), listStatus: 'loading' };
      }
      return { ...state, listStatus: 'loading', listError: null };

    case FETCH_COLLABORATORS_SUCCESS:
      if (!matchesMembership(state, payload)) return state;
      return {
        ...state,
        owner: payload.owner || null,
        collaborators: payload.collaborators || [],
        isOwner: Boolean(payload.isOwner),
        listStatus: 'success',
        listError: null,
      };

    case FETCH_COLLABORATORS_FAILURE:
      if (!matchesMembership(state, payload)) return state;
      return { ...state, listStatus: 'error', listError: payload.error };

    case SEARCH_COLLABORATOR_USERS: {
      if (!sameTrip(payload.tripId, state.tripId)) return state;
      const query = payload.query || '';
      return {
        ...state,
        searchQuery: query,
        searchResults: [],
        searchStatus: isSearchableQuery(query) ? 'loading' : 'idle',
        searchError: null,
      };
    }

    case SEARCH_COLLABORATOR_USERS_SUCCESS:
      if (!matchesSearch(state, payload)) {
        return state;
      }
      return {
        ...state,
        searchResults: payload.results || [],
        searchStatus: 'success',
        searchError: null,
      };

    case SEARCH_COLLABORATOR_USERS_FAILURE:
      if (!matchesSearch(state, payload)) {
        return state;
      }
      return {
        ...state,
        searchResults: [],
        searchStatus: 'error',
        searchError: payload.error,
      };

    case ADD_COLLABORATOR_STARTED:
      if (!sameTrip(payload.tripId, state.tripId)) return state;
      return {
        ...state,
        addStatus: 'loading',
        addError: null,
        addingUserId: payload.userId,
        addedUser: null,
      };

    case ADD_COLLABORATOR_SUCCESS: {
      if (!sameTrip(payload.tripId, state.tripId)) return state;
      const user = payload.user;
      const others = state.collaborators.filter((c) => c.id !== user.id);
      return {
        ...state,
        collaborators: [...others, user].sort(byUsername),
        ...invalidateSearch(state),
        addStatus: 'success',
        addError: null,
        addingUserId: null,
        addedUser: user,
      };
    }

    case ADD_COLLABORATOR_FAILURE:
      if (!sameTrip(payload.tripId, state.tripId)) return state;
      return {
        ...state,
        addStatus: 'error',
        addError: payload.error,
        addingUserId: null,
      };

    case REMOVE_COLLABORATOR_STARTED:
      if (!sameTrip(payload.tripId, state.tripId)) return state;
      return {
        ...state,
        removeStatus: 'loading',
        removeError: null,
        removingUserId: payload.userId,
      };

    case REMOVE_COLLABORATOR_SUCCESS:
      if (!sameTrip(payload.tripId, state.tripId) || payload.userId !== state.removingUserId)
        return state;
      return {
        ...state,
        collaborators: state.collaborators.filter((c) => c.id !== payload.userId),
        ...invalidateSearch(state),
        removeStatus: 'success',
        removeError: null,
        removingUserId: null,
      };

    case REMOVE_COLLABORATOR_FAILURE:
      if (!sameTrip(payload.tripId, state.tripId) || payload.userId !== state.removingUserId)
        return state;
      return {
        ...state,
        removeStatus: 'error',
        removeError: payload.error,
        removingUserId: null,
      };

    default:
      return state;
  }
};

export default collaboratorsReducer;
