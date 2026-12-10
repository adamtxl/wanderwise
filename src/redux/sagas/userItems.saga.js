import axios from 'axios';
import { call, put, takeEvery } from 'redux-saga/effects';

// Fetch User Items
function* fetchUserItems() {
  try {
    const response = yield call(axios.get, '/api/user-items');
    yield put({ type: 'SET_USER_ITEMS', payload: response.data });
  } catch (error) {
    console.error('Error fetching user items:', error?.response?.status);
  }
}

// Add User Item
function* addUserItem(action) {
  try {
    const response = yield call(axios.post, '/api/user-items', action.payload);
    yield put({ type: 'FETCH_USER_ITEMS' }); // Refresh user items
  } catch (error) {
    console.error('Error adding user item:', error?.response?.status);
    // Handle unauthorized error
    if (error.response && error.response.status === 401) {
      yield put({ type: 'LOGOUT' });
    }
  }
}

// Delete User Item
function* deleteUserItem(action) {
  try {
    yield call(axios.delete, `/api/user-items/${action.payload}`);
    yield put({ type: 'FETCH_USER_ITEMS' }); // Refresh user items
  } catch (error) {
    console.error('Error deleting user item:', error?.response?.status);
  }
}

// Update User Item
function* updateUserItem(action) {
  try {
    yield call(axios.put, `/api/user-items/${action.payload.item_id}`, action.payload);
    yield put({ type: 'FETCH_USER_ITEMS' }); // Refresh user items
  } catch (error) {
    console.error('Error updating user item:', error?.response?.status);
  }
}

// Root saga for user items
function* userItemsSaga() {
  yield takeEvery('FETCH_USER_ITEMS', fetchUserItems);
  yield takeEvery('ADD_USER_ITEM', addUserItem);
  yield takeEvery('DELETE_USER_ITEM', deleteUserItem);
  yield takeEvery('UPDATE_USER_ITEM', updateUserItem);
}

export default userItemsSaga;
