// @vitest-environment jsdom
/*
  TripDetails component tests (jsdom), focused on who sees the Delete Trip
  controls. Renders with a real Redux store built from the real reducers, no
  sagas, so no HTTP request is made and THE DATABASE IS MOCKED away entirely:
  trip and user data are preloaded into the store. The map, itinerary and
  collaborator children are replaced with lightweight stand-ins so no WebGL
  or Mapbox code loads.
*/
import { configureStore } from '@reduxjs/toolkit';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import TripDetails from './TripDetails';
import categoryReducer from '../../redux/reducers/category.reducer';
import collaboratorsReducer from '../../redux/reducers/collaborators.reducer';
import tripDetailReducer from '../../redux/reducers/tripDetail.reducer';
import user from '../../redux/reducers/user.reducer';

vi.mock('./TripMap', () => ({
  default: () => 'trip map stand-in',
}));

vi.mock('../DailyItinerary/DisplayItinerary', () => ({
  default: () => 'itinerary stand-in',
}));

vi.mock('../Collaborators/TripCollaborators', () => ({
  default: ({ trip_id }) => `collaborators stand-in for trip ${String(trip_id)}`,
}));

const OWNER = { id: 1, username: 'olivia_owner', isAuthenticated: true, isAdmin: false };
const COLLABORATOR = { id: 2, username: 'carl_collab', isAuthenticated: true, isAdmin: false };

const trip = {
  trip_id: 10,
  user_id: OWNER.id,
  trip_name: 'Mock Alaska Trip',
  start_date: '2030-06-01',
  end_date: '2030-06-10',
  locales: 'Juneau, Alaska',
  map_locations: '',
  category_id: 2,
};

const renderTripDetails = ({ currentUser, currentTrip, routeTripId = 10, loading = false }) => {
  const store = configureStore({
    reducer: { user, tripDetailReducer, categoryReducer, collaboratorsReducer },
    preloadedState: {
      user: currentUser,
      tripDetailReducer: { currentTrip, loading, error: null, requestedTripId: '10', requestSeq: 0, sessionGeneration: 0 },
    },
  });
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[`/trip-details/${routeTripId}`]}>
        <Routes>
          <Route path="/trip-details/:tripId" element={<TripDetails />} />
        </Routes>
      </MemoryRouter>
    </Provider>
  );
  return (action) => act(() => store.dispatch(action));
};

const deleteButton = () => screen.queryByRole('button', { name: 'Delete This Trip' });

afterEach(() => {
  cleanup();
});

describe('TripDetails Delete Trip visibility (Redux store, mocked database)', () => {
  it('shows the Delete Trip controls to the trip owner (mocked database)', () => {
    const dispatch = renderTripDetails({ currentUser: OWNER, currentTrip: { data: trip } });
    dispatch({ type: 'SET_TRIP_BY_ID', payload: { data: trip }, meta: { tripId: '10', seq: 1, sessionGeneration: 0 } });

    expect(screen.getByText('Danger Zone')).toBeTruthy();
    fireEvent.click(deleteButton());
    expect(screen.getByRole('button', { name: 'Yes, Delete Trip' })).toBeTruthy();
  });

  it('hides the button and open confirmation during overlapping reloads of cached owner data', () => {
    const dispatch = renderTripDetails({ currentUser: OWNER, currentTrip: { data: trip } });
    const response = (seq) => ({ type: 'SET_TRIP_BY_ID', payload: { data: trip }, meta: { tripId: '10', seq, sessionGeneration: 0 } });
    const fetchTrip = { type: 'FETCH_TRIP_BY_ID', payload: '10' };
    expect(deleteButton()).toBeNull();
    dispatch(response(1));
    fireEvent.click(deleteButton());
    expect(screen.getByRole('button', { name: 'Yes, Delete Trip' })).toBeTruthy();

    dispatch(fetchTrip);
    dispatch(fetchTrip);
    expect(screen.getByText(trip.trip_name)).toBeTruthy();
    expect(deleteButton()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Yes, Delete Trip' })).toBeNull();
    dispatch(response(2));
    expect(deleteButton()).toBeNull();
    dispatch(response(3));
    expect(deleteButton()).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Yes, Delete Trip' })).toBeNull();
  });

  it('honors the trip detail loading flag with matching cached owner data', () => {
    renderTripDetails({
      currentUser: OWNER,
      currentTrip: { data: trip },
      loading: true,
    });
    expect(deleteButton()).toBeNull();
    expect(screen.queryByText('Danger Zone')).toBeNull();
  });

  it('hides the Delete Trip controls from a collaborator (mocked database)', () => {
    const dispatch = renderTripDetails({ currentUser: COLLABORATOR, currentTrip: { data: trip } });
    dispatch({ type: 'SET_TRIP_BY_ID', payload: { data: trip }, meta: { tripId: '10', seq: 1, sessionGeneration: 0 } });

    expect(screen.getByText('Mock Alaska Trip')).toBeTruthy();
    expect(deleteButton()).toBeNull();
    expect(screen.queryByText('Danger Zone')).toBeNull();
  });

  it('hides the Delete Trip controls while the trip is loading (mocked database)', () => {
    renderTripDetails({ currentUser: OWNER, currentTrip: null });

    expect(deleteButton()).toBeNull();
    expect(screen.queryByText('Danger Zone')).toBeNull();
    expect(screen.getByText('collaborators stand-in for trip null')).toBeTruthy();
  });

  it('hides the Delete Trip controls when the loaded trip is not the route trip (mocked database)', () => {
    const dispatch = renderTripDetails({
      currentUser: OWNER,
      currentTrip: { data: trip },
      routeTripId: 20,
    });
    dispatch({ type: 'SET_TRIP_BY_ID', payload: { data: trip }, meta: { tripId: '10', seq: 1, sessionGeneration: 0 } });

    expect(deleteButton()).toBeNull();
    expect(screen.queryByText('Danger Zone')).toBeNull();
    // The previous trip's collaborators aren't requested either.
    expect(screen.getByText('collaborators stand-in for trip null')).toBeTruthy();
  });

  it('passes the matching trip id to the collaborators panel (mocked database)', () => {
    renderTripDetails({ currentUser: COLLABORATOR, currentTrip: { data: trip } });

    expect(screen.getByText('collaborators stand-in for trip 10')).toBeTruthy();
  });
});
