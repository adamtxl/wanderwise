const anonymous = { isAuthenticated: false, isAdmin: false };

const userReducer = (state = anonymous, action) => {
  switch (action.type) {
    case 'SET_USER':
      return {
        ...action.payload,
        isAuthenticated: !!action.payload.id,
        isAdmin: action.payload.admin,
      };
    case 'PROFILE_SESSION_MISMATCH':
      return { ...anonymous, loading: true };
    case 'CHECK_SESSION':
      return { ...anonymous, expectedUsername: action.payload?.username };
    case 'LOGIN':
    case 'LOGOUT':
    case 'LOGIN_FAILED':
    case 'LOGIN_FAILED_NO_CODE':
    case 'UNSET_USER':
      return { ...anonymous, sessionClosed: true };
    default:
      return state;
  }
};

export default userReducer;
