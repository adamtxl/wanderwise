// @vitest-environment jsdom
/* F15: popup selection isolation with mocked map renderer, real Redux. */
import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import TripMap from './TripMap';
import rootReducer from '../../redux/reducers/_root.reducer';

vi.mock('react-map-gl', () => ({
  default: ({ children }) => <div>{children}</div>,
  Marker: ({ children }) => <div>{children}</div>,
  Popup: ({ children }) => <div data-testid="popup">{children}</div>,
}));

afterEach(cleanup);

it('selected popup does not survive trip navigation', () => {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch({ type: 'SET_USER', payload: { id: 1 } });
  store.dispatch({ type: 'FETCH_LOCATIONS', payload: 1 });
  store.dispatch({
    type: 'SET_LOCATIONS',
    payload: {
      tripId: '1',
      sessionGeneration: store.getState().location.sessionGeneration,
      locations: [{ itinerary_id: 5, latitude: 10, longitude: 20, title: 'Secret' }],
    },
  });
  const { rerender } = render(
    <Provider store={store}>
      <TripMap tripId={1} />
    </Provider>
  );
  fireEvent.click(screen.getByAltText('Selection marker'));
  expect(screen.getByTestId('popup')).toBeTruthy();
  rerender(
    <Provider store={store}>
      <TripMap tripId={2} />
    </Provider>
  );
  expect(screen.queryByTestId('popup')).toBeNull();
  expect(screen.queryByAltText('Selection marker')).toBeNull();
});
