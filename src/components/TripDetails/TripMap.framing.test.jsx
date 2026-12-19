// @vitest-environment jsdom
import { configureStore } from '@reduxjs/toolkit';
import { act, cleanup, render } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import TripMap from './TripMap';
import rootReducer from '../../redux/reducers/_root.reducer';
const ops = { easeTo: vi.fn(), fitBounds: vi.fn(), getContainer: () => ({ clientWidth: 800, clientHeight: 600 }) };
let onLoadProp;
vi.mock('react-map-gl', async () => {
  const React = await import('react');
  const MockMap = React.forwardRef((props, ref) => { onLoadProp = props.onLoad; React.useImperativeHandle(ref, () => ops); return <div>{props.children}</div>; });
  MockMap.displayName = 'MockMap';
  return {
    default: MockMap,
    Marker: ({ children }) => <div>{children}</div>,
    Popup: ({ children }) => <div>{children}</div>,
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
function setup(locs, tripId = 1) {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch({ type: 'SET_USER', payload: { id: 1 } });
  const setLocs = (l, id = tripId) => { store.dispatch({ type: 'FETCH_LOCATIONS', payload: id }); store.dispatch({ type: 'SET_LOCATIONS', payload: { tripId: String(id), sessionGeneration: store.getState().location.sessionGeneration, locations: l } }); };
  if (locs) setLocs(locs);
  const v = render(<Provider store={store}><TripMap tripId={tripId} /></Provider>);
  return { store, v, setLocs };
}
const one = [{ itinerary_id: 5, latitude: 10, longitude: 20 }];
const two = [{ itinerary_id: 5, latitude: 10, longitude: 20 }, { itinerary_id: 6, latitude: 11, longitude: 21 }];
it('data before readiness: frames once on load, equivalent refresh no reposition', () => {
  const { setLocs } = setup(one);
  expect(ops.easeTo).not.toHaveBeenCalled();
  act(() => onLoadProp());
  expect(ops.easeTo).toHaveBeenCalledTimes(1);
  expect(ops.easeTo.mock.calls[0][0].zoom).toBe(14);
  act(() => setLocs([...one]));
  expect(ops.easeTo).toHaveBeenCalledTimes(1);
});
it('ready before data; multi-point fitBounds', () => {
  const { setLocs } = setup(null);
  act(() => onLoadProp());
  act(() => setLocs(two));
  expect(ops.fitBounds).toHaveBeenCalledTimes(1);
});
it('trip change identical bounds reframes once, then equivalent refresh does not', () => {
  const { store, v, setLocs } = setup(one, 1);
  act(() => onLoadProp());
  expect(ops.easeTo).toHaveBeenCalledTimes(1);
  act(() => setLocs(one, 2));
  v.rerender(<Provider store={store}><TripMap tripId={2} /></Provider>);
  expect(ops.easeTo).toHaveBeenCalledTimes(2);
  act(() => setLocs([...one], 2));
  expect(ops.easeTo).toHaveBeenCalledTimes(2);
});
it('failed easeTo retries exactly once on equivalent refresh', () => {
  ops.easeTo.mockImplementationOnce(() => { throw new Error('boom'); });
  const { setLocs } = setup(one);
  act(() => onLoadProp());
  expect(ops.easeTo).toHaveBeenCalledTimes(1);
  act(() => setLocs([...one]));
  expect(ops.easeTo).toHaveBeenCalledTimes(2);
  act(() => setLocs([...one]));
  expect(ops.easeTo).toHaveBeenCalledTimes(2);
});
it('failed fitBounds retries exactly once on equivalent refresh', () => {
  ops.fitBounds.mockImplementationOnce(() => { throw new Error('boom'); });
  const { setLocs } = setup(two);
  act(() => onLoadProp());
  expect(ops.fitBounds).toHaveBeenCalledTimes(1);
  act(() => setLocs([...two]));
  expect(ops.fitBounds).toHaveBeenCalledTimes(2);
  act(() => setLocs([...two]));
  expect(ops.fitBounds).toHaveBeenCalledTimes(2);
});
