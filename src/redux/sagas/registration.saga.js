import axios from 'axios';
import { put, select, takeLatest } from 'redux-saga/effects';

// worker Saga: will be fired on "REGISTER" actions
function* registerUser(action) {
  const epoch = yield select((state) => state.profile.epoch);
  try {
    yield put({ type: 'CLEAR_REGISTRATION_ERROR' });

    // Send registration request to the backend
    yield axios.post('/api/user/register', action.payload);

    // On successful registration, automatically log in
    if ((yield select((state) => state.profile.epoch)) !== epoch) return;
    const { username, password } = action.payload;
    yield put({ type: 'LOGIN', payload: { username, password } });

    // Dispatch success action
    yield put({ type: 'REGISTRATION_SUCCESS' });
  } catch (error) {
    // Log only the status: the error's request config contains the password.
    console.log('Error with user registration, status:', error?.response?.status);

    const status = error.response && error.response.status;
    const code = error.response && error.response.data && error.response.data.code;

    if (status === 409 && code === 'EMAIL_TAKEN') {
      yield put({ type: 'REGISTRATION_FAILED_DUPLICATE_EMAIL' });
    } else if (status === 400 && code === 'INVALID_EMAIL') {
      yield put({ type: 'REGISTRATION_FAILED_INVALID_EMAIL' });
    } else if (status === 409) {
      // Duplicate username (USERNAME_TAKEN) or any other conflict
      yield put({ type: 'REGISTRATION_FAILED_DUPLICATE' });
    } else {
      // General failure
      yield put({ type: 'REGISTRATION_FAILED' });
    }
  }
}

function* registrationSaga() {
  yield takeLatest('REGISTER', registerUser);
}

export default registrationSaga;
