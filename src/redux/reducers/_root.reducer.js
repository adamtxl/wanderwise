import { combineReducers } from 'redux';

import categoryReducer from './category.reducer.js';
import checklistReducer from './checklist.reducer.js';
import collaboratorsReducer from './collaborators.reducer.js';
import errors from './errors.reducer';
import itineraryReducer from './itinerary.reducer';
import itineraryMapItems from './itineraryMapItems.reducer.js';
import locationReducer from './location.reducer.js';
import mapItemReducer from './mapItemReducer.js';
import packingList from './packingList.reducer';
import profile from './profile.reducer';
import trip from './trip.reducer';
import tripDetailReducer from './tripDetail.reducer';
import user from './user.reducer';
import userItems from './userItems.reducer';

// rootReducer is the primary reducer for our entire project
// It bundles up all of the other reducers so our project can use them.
// This is imported in index.js as rootSaga

// Lets make a bigger object for our store, with the objects from our reducers.
// This is what we get when we use 'state' inside of 'mapStateToProps'
const combinedReducer = combineReducers({
  errors, // contains registrationMessage and loginMessage
  user, // will have an id and username if someone is logged in
  profile, // My Profile data plus per-form status and error codes
  trip, // will have an array of trips
  itineraries: itineraryReducer, // will have an array of itineraries
  packingList, // will have an array of packing list items
  userItems, // will have an array of user items
  tripDetailReducer, // will have an array of trip details
  mapItems: mapItemReducer,
  location: locationReducer,
  collaboratorsReducer,
  categoryReducer,
  checklistReducer,
  itineraryMapItems,
});

// Gate session outcomes before any slice can consume the old account's data.
// Profile workers handle their own epoch and outstanding write tickets.
const sessionOutcomes = new Set([
  'SET_USER',
  'UNSET_USER',
  'CHECK_SESSION',
  'PROFILE_SESSION_MISMATCH',
  'LOGIN_FAILED',
  'LOGIN_FAILED_NO_CODE',
]);

export default function rootReducer(state, action) {
  if (
    sessionOutcomes.has(action.type) &&
    action.meta &&
    action.meta.epoch !== state?.profile.epoch
  ) {
    return state;
  }
  return combinedReducer(state, action);
}
