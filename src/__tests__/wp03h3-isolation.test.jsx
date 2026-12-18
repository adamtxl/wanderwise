// @vitest-environment jsdom
import { render, act, cleanup, fireEvent } from '@testing-library/react';
import axios from 'axios';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { applyMiddleware, createStore } from 'redux';
import saga from 'redux-saga';
import { it, expect, vi, afterEach } from 'vitest';

import Details from '../components/TripDetails/TripDetails';
import Past from '../components/Trips/PastTrips';
import Current from '../components/Trips/Trips';
import root from '../redux/reducers/_root.reducer';
import trips from '../redux/sagas/trip.saga';
vi.mock('axios', () => ({ default: {} }));
vi.mock('../components/TripDetails/TripMap', () => ({
  default: () => null,
}));
vi.mock('../components/Collaborators/TripCollaborators', () => ({
  default: () => null,
}));
vi.mock('../components/DailyItinerary/DisplayItinerary', () => ({
  default: () => null,
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const row = (n, name = 'Trip ' + n) => ({
  trip_id: n,
  user_id: 1,
  trip_name: name,
  locales: 'Location ' + n,
  start_date: '2030-01-01',
  end_date: '2030-01-05',
  category_id: 1,
});
const F = 'FETCH_TRIP_BY_ID';
function setup() {
  const m = saga(),
    store = createStore(root, applyMiddleware(m)),
    q = [];
  for (const method of ['get', 'post', 'put', 'delete'])
    axios[method] = vi.fn(
      (url) =>
        new Promise((resolve, reject) =>
          q.push({
            method,
            url,
            ok: (data) => resolve({ data: { success: true, data } }),
            fail: () => reject({ message: 'denied', response: { status: 404 } }),
          })
        )
    );
  m.run(trips);
  const send = (type, payload, meta) => {
    store.dispatch({ type, payload, meta });
    return q.at(-1);
  };
  send('SET_USER', { id: 1 });
  return { store, q, send, state: store.getState };
}
for (const transition of ['navigation', 'replacement', 'logout'])
  it('late update after ' + transition, async () => {
    const { send, q, state } = setup();
    send(F, 1).ok(row(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const save = send('UPDATE_TRIP', row(1));
    if (transition === 'replacement') send('SET_USER', { id: 2 });
    if (transition === 'logout') send('LOGOUT');
    else {
      send(F, 2).ok(row(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const before = q.length;
    save.ok(row(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const r of q.slice(before)) r.ok(row(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(axios.put).toHaveBeenCalledTimes(1);
    expect.soft(q.slice(before).map((r) => r.url)).toEqual([]);
    expect(state().tripDetailReducer.currentTrip?.data?.trip_id).toBe(
      transition === 'logout' ? undefined : 2
    );
  });
for (const op of ['CREATE_TRIP', 'DELETE_TRIP'])
  it(op + ' keeps past mode', async () => {
    const { send, state } = setup();
    send('FETCH_TRIPS').ok([row(1)]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const write = send(op, op === 'CREATE_TRIP' ? row(4) : 1);
    send('FETCH_PAST_TRIPS').ok([row(2)]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    write.ok(row(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state().trip.mode).toBe('past');
  });
it('stale login outcome ignored and counter settles across sessions', async () => {
  const { send, state } = setup();
  const epoch = state().profile.epoch,
    old = send(F, 1);
  send('SET_USER', { id: 2 });
  send(F, '1').ok(row(1, 'new'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  send('UNSET_USER', undefined, { epoch });
  expect(state().collaboratorsReducer.pendingTripFetches).toBe(1);
  old.fail();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state().collaboratorsReducer.pendingTripFetches).toBe(0);
  expect(state().tripDetailReducer.currentTrip.data.trip_name).toBe('new');
});
function details() {
  const { store, q, state } = setup();
  let nav;
  const frames = [];
  function Page() {
    nav = useNavigate();
    React.useLayoutEffect(() => {
      frames.push(document.body.textContent);
    });
    return <Details />;
  }
  const v = render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/detail/1']}>
        <Routes>
          <Route path="/detail/:tripId" element={<Page />} />
        </Routes>
      </MemoryRouter>
    </Provider>
  );
  return { v, q, state, frames, go: () => nav('/detail/2') };
}
it('no committed A detail frame on B route', async () => {
  const { q, frames, go } = details();
  await act(async () => q[0].ok(row(1, 'A-only title')));
  expect(document.body.textContent).toContain('A-only title');
  frames.length = 0;
  await act(async () => go());
  expect(frames.some((x) => x.includes('A-only title'))).toBe(false);
});
it('save waits for PUT before detail refresh', async () => {
  const { v, q } = details();
  await act(async () => q[0].ok(row(1)));
  fireEvent.click(v.getByText(/Edit Trip/));
  await act(async () => fireEvent.click(v.getByText('Save Changes')));
  expect(q.map((x) => x.method)).toEqual(['get', 'put']);
});
it('denied detail cannot submit an empty trip id', async () => {
  const { v, q } = details();
  await act(async () => q[0].fail());
  const edit = v.queryByText(/Edit Trip/);
  if (edit && !edit.disabled) {
    fireEvent.click(edit);
    const save = v.queryByText('Save Changes');
    if (save) await act(async () => fireEvent.click(save));
  }
  expect(axios.put).not.toHaveBeenCalled();
});
for (const [Page, empty] of [
  [Current, 'No trips planned yet'],
  [Past, 'No past trips yet'],
])
  it('avoid false empty state ' + empty, async () => {
    vi.useFakeTimers();
    const { store, q, state } = setup();
    const v = render(
      <Provider store={store}>
        <MemoryRouter>
          <Page />
        </MemoryRouter>
      </Provider>
    );
    await act(async () => vi.advanceTimersByTime(1100));
    expect(state().trip.loading).toBe(true);
    expect.soft(v.queryByText(empty)).toBeNull();
    await act(async () => q[0].fail());
    expect(state().trip.error).toBeTruthy();
    expect(v.queryByText(empty)).toBeNull();
  });
it('reopening edit uses the confirmed same-trip name', async () => {
  const { v, q } = details();
  await act(async () => q[0].ok(row(1, 'Original')));
  fireEvent.click(v.getByText(/Edit Trip/));
  fireEvent.change(v.container.querySelector('[name=trip_name]'), {
    target: { value: 'Revised' },
  });
  await act(async () => fireEvent.click(v.getByText('Save Changes')));
  await act(async () => q[1].ok(row(1, 'Revised')));
  for (const r of q.slice(2)) await act(async () => r.ok(row(1, 'Revised')));
  expect(v.getByText('Revised')).toBeTruthy();
  fireEvent.click(v.getByText(/Edit Trip/));
  expect(v.container.querySelector('[name=trip_name]').value).toBe('Revised');
});
it('owner controls wait for every overlapping detail read', async () => {
  const { v, q, state, go } = details();
  await act(async () => go());
  await act(async () => q[1].ok(row(2)));
  expect(state().collaboratorsReducer.pendingTripFetches).toBe(1);
  expect(v.queryByText('Danger Zone')).toBeNull();
  await act(async () => q[0].fail());
  expect(state().collaboratorsReducer.pendingTripFetches).toBe(0);
  expect(v.getByText('Danger Zone')).toBeTruthy();
  expect(v.getByText('Trip 2')).toBeTruthy();
});
for (const [Page, path] of [
  [Current, '/api/trips'],
  [Past, '/api/trips/past'],
  [Details, '/api/trips/1'],
])
  it('mounted account replacement ' + path, async () => {
    const { store, q, send, state } = setup();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/d/1']}>
          <Routes>
            <Route path="/d/:tripId" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </Provider>
    );
    await act(async () => q[0].ok(Page === Details ? row(1) : [row(1)]));
    await act(async () => send('SET_USER', { id: 2 }));
    expect(document.body.textContent).not.toContain('Trip 1');
    expect(q.map((x) => x.url)).toEqual([path, path]);
    await act(async () => q[1].fail());
    expect(state().trip.loading || state().tripDetailReducer.loading).toBe(false);
  });
for (const phase of ['pending', 'failed'])
  it('safe planning controls ' + phase, async () => {
    const { v, q } = details();
    if (phase === 'failed') await act(async () => q[0].fail());
    expect.soft(v.container.textContent).not.toContain('Invalid date');
    for (const label of ['Daily Itinerary', 'Packing List', 'Trip Checklist']) {
      const b = v.queryByText(label)?.closest('button');
      expect.soft(!b || b.disabled).toBe(true);
    }
  });
it('failed save never refreshes', async () => {
  const { v, q } = details();
  await act(async () => q[0].ok(row(1)));
  fireEvent.click(v.getByText(/Edit Trip/));
  await act(async () => fireEvent.click(v.getByText('Save Changes')));
  await act(async () => q[1].fail());
  expect(q.map((r) => r.method)).toEqual(['get', 'put']);
});
for (const end of [undefined, '2030-02-30', null])
  it('bad end date ' + end, async () => {
    const { v, q } = details();
    await act(async () => q[0].ok({ ...row(1), end_date: end }));
    const header = v.container.querySelector('.td-meta').textContent;
    expect.soft(header).not.toMatch(/Invalid date|NaN| – /);
    fireEvent.click(v.getByText(/Edit Trip/));
    expect(v.container.querySelector('input[name=end_date]').value).toBe('');
  });

it('discards an open edit on trip change and saves only the destination trip', async () => {
  const { v, q, go } = details();
  await act(async () => q[0].ok(row(1)));
  fireEvent.click(v.getByText(/Edit Trip/));
  fireEvent.change(v.getByDisplayValue('Trip 1'), { target: { value: 'A draft' } });
  await act(async () => go());
  expect(v.queryByText('Save Changes')).toBeNull();
  await act(async () => q[1].ok(row(2)));
  expect(v.queryByDisplayValue('A draft')).toBeNull();
  fireEvent.click(v.getByText(/Edit Trip/));
  expect(v.getByDisplayValue('Trip 2')).toBeTruthy();
  fireEvent.click(v.getByText('Save Changes'));
  expect(axios.put).toHaveBeenCalledTimes(1);
  expect(axios.put.mock.calls[0][0]).toBe('/api/trips/2');
  await act(async () => q[2].fail());
});
