const initialState = {
  data: null,
  emailSaveResult: null,
  accountId: null,
  epoch: 0,
  status: { load: 'idle', name: 'idle', email: 'idle' },
  error: { load: null, name: null, email: null },
  latestSeq: { load: 0, name: 0, email: 0 },
  loadOverlapsWrite: { name: false, email: false },
  // Only account IDs and request numbers survive a session boundary. An old
  // HTTP write may still commit if the same account signs back in.
  pendingWrites: {},
};

export const pendingProfileWrite = (state, section) =>
  state.pendingWrites[state.accountId]?.[section];

export const isProfileReady = (state, user) =>
  user?.isAuthenticated === true &&
  user.id != null &&
  state?.status.load === 'loaded' &&
  state.accountId === user.id &&
  state.data?.id === user.id;

const resetSession = (state, accountId) => ({
  ...initialState,
  accountId,
  epoch: state.epoch + 1,
  pendingWrites: state.pendingWrites,
});

const fieldsFor = (data, section) =>
  section === 'name'
    ? { first_name: data.first_name, last_name: data.last_name }
    : { email: data.email, email_verified: data.email_verified };

const startRequest = (state, { section, epoch, seq, accountId }) => {
  if (epoch !== state.epoch || accountId !== state.accountId || seq <= state.latestSeq[section]) {
    return state;
  }
  const loading = section === 'load';
  if (!loading && (state.status.load !== 'loaded' || pendingProfileWrite(state, section))) {
    return state;
  }
  return {
    ...state,
    latestSeq: { ...state.latestSeq, [section]: seq },
    status: { ...state.status, [section]: loading ? 'loading' : 'saving' },
    error: { ...state.error, [section]: null },
    loadOverlapsWrite: loading
      ? { name: !!pendingProfileWrite(state, 'name'), email: !!pendingProfileWrite(state, 'email') }
      : state.loadOverlapsWrite,
    pendingWrites: loading
      ? state.pendingWrites
      : {
          ...state.pendingWrites,
          [accountId]: { ...state.pendingWrites[accountId], [section]: seq },
        },
  };
};

const finishRequest = (state, action) => {
  const { epoch, seq, section, accountId } = action.meta;
  const loading = section === 'load';
  let pendingWrites = state.pendingWrites;
  if (!loading) {
    if (pendingWrites[accountId]?.[section] !== seq) return state;
    const remaining = { ...pendingWrites[accountId] };
    delete remaining[section];
    pendingWrites = { ...pendingWrites };
    if (Object.keys(remaining).length) pendingWrites[accountId] = remaining;
    else delete pendingWrites[accountId];
  }
  if (epoch !== state.epoch || seq !== state.latestSeq[section] || accountId !== state.accountId) {
    if (loading) return state;
    if (state.accountId !== accountId) return { ...state, pendingWrites };
    // The previous session may have committed after this session loaded.
    // Disable submissions and invalidate any read started before settlement.
    return {
      ...state,
      pendingWrites,
      latestSeq: { ...state.latestSeq, load: 0 },
      status: { ...state.status, [section]: 'idle', load: 'loading' },
    };
  }

  const response = action.payload;
  const failed = action.type === 'SET_PROFILE_ERROR' || !response || response.id !== accountId;
  if (failed) {
    return {
      ...state,
      pendingWrites,
      status: { ...state.status, [section]: 'error' },
      error: {
        ...state.error,
        [section]: action.type === 'SET_PROFILE_ERROR' ? response.code : 'UNKNOWN',
      },
    };
  }

  let data = state.data;
  let emailSaveResult = state.emailSaveResult;
  if (loading) {
    data = { ...data, id: response.id, username: response.username };
    for (const group of ['name', 'email']) {
      // A load can read the row before an overlapping write commits. Keep
      // the accepted values of that group and merge the independent group.
      if (!state.data || (!state.loadOverlapsWrite[group] && state.latestSeq[group] < seq)) {
        Object.assign(data, fieldsFor(response, group));
      }
    }
  } else {
    data = { ...data, ...fieldsFor(response, section) };
    if (section === 'email') {
      emailSaveResult = 'removed';
      if (response.email !== null)
        emailSaveResult = response.email_verified ? 'verified' : 'unverified';
    }
  }
  return {
    ...state,
    data,
    emailSaveResult,
    pendingWrites,
    status: { ...state.status, [section]: loading ? 'loaded' : 'saved' },
    error: { ...state.error, [section]: null },
  };
};

export default function profileReducer(state = initialState, action) {
  switch (action.type) {
    case 'SET_PROFILE_STATUS':
      return action.meta?.seq > 0 ? startRequest(state, action.meta) : state;
    case 'SET_PROFILE':
    case 'SET_PROFILE_ERROR':
      return action.meta?.seq > 0 ? finishRequest(state, action) : state;
    case 'CLEAR_PROFILE_STATUS':
      return {
        ...state,
        status: {
          load: 'idle',
          name: pendingProfileWrite(state, 'name') ? 'saving' : 'idle',
          email: pendingProfileWrite(state, 'email') ? 'saving' : 'idle',
        },
        error: initialState.error,
      };
    case 'SET_USER': {
      const id = action.payload?.id ?? null;
      return id === state.accountId ? state : resetSession(state, id);
    }
    case 'LOGIN':
    case 'LOGOUT':
    case 'PROFILE_SESSION_MISMATCH':
    case 'UNSET_USER':
      return resetSession(state, null);
    default:
      return state;
  }
}
