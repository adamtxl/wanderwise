// @vitest-environment jsdom
/*
  TripCollaborators component tests (jsdom). Renders with a real Redux store
  built from the real collaborators reducer, without sagas. No HTTP request is
  made and THE DATABASE IS MOCKED away entirely: server responses are
  simulated by dispatching the success/failure actions the saga would send.
*/
import { configureStore } from '@reduxjs/toolkit';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it } from 'vitest';

import TripCollaborators from './TripCollaborators';
import collaboratorsReducer, {
  ADD_COLLABORATOR,
  ADD_COLLABORATOR_FAILURE,
  ADD_COLLABORATOR_STARTED,
  ADD_COLLABORATOR_SUCCESS,
  COLLABORATORS_RESET,
  FETCH_COLLABORATORS,
  FETCH_COLLABORATORS_FAILURE,
  FETCH_COLLABORATORS_SUCCESS,
  REMOVE_COLLABORATOR,
  REMOVE_COLLABORATOR_FAILURE,
  REMOVE_COLLABORATOR_STARTED,
  REMOVE_COLLABORATOR_SUCCESS,
  SEARCH_COLLABORATOR_USERS,
  SEARCH_COLLABORATOR_USERS_FAILURE,
  SEARCH_COLLABORATOR_USERS_SUCCESS,
} from '../../redux/reducers/collaborators.reducer';

const owner = { id: 1, username: 'olivia_owner' };
const carl = { id: 2, username: 'carl_collab' };
const nora = { id: 4, username: 'newbie_nora' };
const newton = { id: 5, username: 'newton' };

const setup = (tripId = 10) => {
  const actions = [];
  const recorder = () => (next) => (action) => {
    actions.push(action);
    return next(action);
  };
  const store = configureStore({
    reducer: { collaboratorsReducer },
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(recorder),
  });
  const view = (id) => (
    <Provider store={store}>
      <TripCollaborators trip_id={id} />
    </Provider>
  );
  const utils = render(view(tripId));
  return {
    store,
    actions,
    ofType: (type) => actions.filter((a) => a.type === type),
    serverSends: (action) => act(() => store.dispatch(action)),
    switchTrip: (id) => utils.rerender(view(id)),
  };
};

const loadList = (
  serverSends,
  { tripId = 10, collaborators = [carl], isOwner = true, membershipVersion = 1 } = {}
) =>
  serverSends({
    type: FETCH_COLLABORATORS_SUCCESS,
    payload: { tripId, membershipVersion, owner, collaborators, isOwner },
  });

const searchBox = () => screen.queryByRole('searchbox', { name: /search users/i });
const typeQuery = (value) => fireEvent.change(searchBox(), { target: { value } });

afterEach(() => {
  cleanup();
});

describe('TripCollaborators list (Redux store, mocked database)', () => {
  it('resets and fetches for the trip, showing a loading state (mocked database)', () => {
    const { actions } = setup(10);
    expect(actions.map((a) => a.type)).toEqual([COLLABORATORS_RESET, FETCH_COLLABORATORS]);
    expect(actions[1].payload).toEqual({ tripId: 10 });
    expect(screen.getByText(/Loading collaborators/)).toBeTruthy();
  });

  it('shows the owner labeled Owner and collaborators labeled Collaborator (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends);

    const ownerRow = screen.getByTestId('trip-owner');
    expect(within(ownerRow).getByText('olivia_owner')).toBeTruthy();
    expect(within(ownerRow).getByText('Owner')).toBeTruthy();

    const carlRow = screen.getByTestId('collaborator-2');
    expect(within(carlRow).getByText('carl_collab')).toBeTruthy();
    expect(within(carlRow).getByText('Collaborator')).toBeTruthy();
    expect(within(carlRow).queryByText('Owner')).toBeNull();
  });

  it('gives the owner search and remove controls (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends, { isOwner: true });

    expect(searchBox()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove carl_collab' })).toBeTruthy();
  });

  it('shows non-owners a read-only list with no search, add or remove controls (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends, { isOwner: false });

    expect(screen.getByText('carl_collab')).toBeTruthy();
    expect(searchBox()).toBeNull();
    expect(screen.queryByText('Add Collaborator')).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('shows the empty state when there are no collaborators (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends, { collaborators: [] });

    expect(screen.getByText('No collaborators yet')).toBeTruthy();
    expect(screen.getByText('Owner')).toBeTruthy();
  });

  it('shows an error state when the list fails to load (mocked database)', () => {
    const { serverSends } = setup();
    serverSends({
      type: FETCH_COLLABORATORS_FAILURE,
      payload: { tripId: 10, membershipVersion: 1, error: 'Trip not found' },
    });

    expect(screen.getByText('Trip not found')).toBeTruthy();
    expect(screen.queryByText(/Loading collaborators/)).toBeNull();
  });
});

describe('TripCollaborators remove confirmation (Redux store, mocked database)', () => {
  it('asks inline, and Cancel dispatches nothing and restores the row (mocked database)', () => {
    const { serverSends, ofType } = setup();
    loadList(serverSends);

    fireEvent.click(screen.getByRole('button', { name: 'Remove carl_collab' }));
    const row = screen.getByTestId('collaborator-2');
    expect(within(row).getByText('Remove carl_collab?')).toBeTruthy();
    expect(within(row).getByRole('button', { name: /confirm/i })).toBeTruthy();
    expect(ofType(REMOVE_COLLABORATOR)).toHaveLength(0);

    fireEvent.click(within(row).getByRole('button', { name: /cancel/i }));
    expect(ofType(REMOVE_COLLABORATOR)).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Remove carl_collab' })).toBeTruthy();
    expect(screen.getByText('carl_collab')).toBeTruthy();
    expect(screen.queryByText('Remove carl_collab?')).toBeNull();
  });

  it('dispatches the remove for that trip and user only after Confirm (mocked database)', () => {
    const { serverSends, ofType } = setup();
    loadList(serverSends);

    fireEvent.click(screen.getByRole('button', { name: 'Remove carl_collab' }));
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));

    expect(ofType(REMOVE_COLLABORATOR)).toEqual([
      { type: REMOVE_COLLABORATOR, payload: { tripId: 10, userId: carl.id } },
    ]);
    serverSends({ type: REMOVE_COLLABORATOR_STARTED, payload: { tripId: 10, userId: carl.id } });
    expect(screen.getByText('Removing…')).toBeTruthy();
  });

  it('keeps every Remove control disabled until the confirmed request settles', () => {
    const { serverSends, ofType } = setup();
    loadList(serverSends, { collaborators: [carl, nora] });
    fireEvent.click(screen.getByRole('button', { name: 'Remove carl_collab' }));
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    const first = { tripId: 10, userId: carl.id };
    serverSends({ type: REMOVE_COLLABORATOR_STARTED, payload: first });
    const other = screen.getByRole('button', { name: 'Remove newbie_nora' });
    expect(other.disabled).toBe(true);
    fireEvent.click(other);
    expect(screen.queryByRole('button', { name: /confirm/i })).toBeNull();
    expect(ofType(REMOVE_COLLABORATOR)).toHaveLength(1);
    for (const type of [REMOVE_COLLABORATOR_SUCCESS, REMOVE_COLLABORATOR_FAILURE]) {
      serverSends({ type, payload: { tripId: 10, userId: nora.id, error: 'Late response' } });
      expect(other.disabled).toBe(true);
      expect(screen.getByText('Removing…')).toBeTruthy();
    }
    serverSends({ type: REMOVE_COLLABORATOR_SUCCESS, payload: first });
    expect(other.disabled).toBe(false);
  });

  it('shows remove success and error states (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends, { collaborators: [carl, nora] });

    fireEvent.click(screen.getByRole('button', { name: 'Remove carl_collab' }));
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    serverSends({ type: REMOVE_COLLABORATOR_STARTED, payload: { tripId: 10, userId: carl.id } });
    serverSends({
      type: REMOVE_COLLABORATOR_SUCCESS,
      payload: { tripId: 10, userId: carl.id },
    });
    expect(screen.queryByText('carl_collab')).toBeNull();
    expect(screen.getByText('Collaborator removed.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove newbie_nora' }));
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    serverSends({ type: REMOVE_COLLABORATOR_STARTED, payload: { tripId: 10, userId: nora.id } });
    serverSends({
      type: REMOVE_COLLABORATOR_FAILURE,
      payload: { tripId: 10, userId: nora.id, error: 'Collaborator not found' },
    });
    expect(screen.getByText('Collaborator not found')).toBeTruthy();
    expect(screen.getByText('newbie_nora')).toBeTruthy();
  });
});

describe('TripCollaborators search and add (Redux store, mocked database)', () => {
  it('shows a hint below 3 trimmed characters and no searching state (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends);

    expect(screen.getByText(/Type at least 3 characters/)).toBeTruthy();
    typeQuery('  ab  ');
    expect(screen.getByText(/Type at least 3 characters/)).toBeTruthy();
    expect(screen.queryByText('Searching…')).toBeNull();
  });

  it('shows searching, results, empty and error states (mocked database)', () => {
    const { serverSends, ofType } = setup();
    loadList(serverSends);

    typeQuery('new');
    const lastSearch = ofType(SEARCH_COLLABORATOR_USERS).at(-1);
    expect(lastSearch.payload).toEqual({ tripId: 10, query: 'new' });
    expect(screen.getByText('Searching…')).toBeTruthy();
    expect(screen.queryByText(/Type at least 3 characters/)).toBeNull();

    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
    });
    expect(screen.getByRole('button', { name: 'Add newbie_nora' })).toBeTruthy();

    typeQuery('zzz');
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'zzz', membershipVersion: 1, results: [] },
    });
    expect(screen.getByText('No matching users')).toBeTruthy();

    typeQuery('err');
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_FAILURE,
      payload: { tripId: 10, query: 'err', membershipVersion: 1, error: 'Search failed' },
    });
    expect(screen.getByText('Search failed')).toBeTruthy();
  });

  it('ignores results for an outdated query (mocked database)', () => {
    const { serverSends } = setup();
    loadList(serverSends);

    typeQuery('new');
    typeQuery('newb');
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
    });
    expect(screen.queryByText('newbie_nora')).toBeNull();
    expect(screen.getByText('Searching…')).toBeTruthy();
  });

  it('shows add loading, success and error states (mocked database)', () => {
    const { serverSends, ofType } = setup();
    loadList(serverSends);

    typeQuery('new');
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora, newton] },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add newbie_nora' }));
    expect(ofType(ADD_COLLABORATOR)).toEqual([
      { type: ADD_COLLABORATOR, payload: { tripId: 10, userId: nora.id } },
    ]);
    serverSends({ type: ADD_COLLABORATOR_STARTED, payload: { tripId: 10, userId: nora.id } });
    expect(screen.getByText('Adding…')).toBeTruthy();

    serverSends({ type: ADD_COLLABORATOR_SUCCESS, payload: { tripId: 10, user: nora } });
    expect(screen.getByText('Added newbie_nora as a collaborator.')).toBeTruthy();
    const noraRow = screen.getByTestId('collaborator-4');
    expect(within(noraRow).getByText('Collaborator')).toBeTruthy();

    expect(screen.getByText('Searching…')).toBeTruthy();
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 2, results: [newton] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add newton' }));
    serverSends({ type: ADD_COLLABORATOR_STARTED, payload: { tripId: 10, userId: newton.id } });
    serverSends({
      type: ADD_COLLABORATOR_FAILURE,
      payload: { tripId: 10, userId: newton.id, error: 'User is already a collaborator' },
    });
    expect(screen.getByText('User is already a collaborator')).toBeTruthy();
  });
});

describe('TripCollaborators trip switching (Redux store, mocked database)', () => {
  it('never shows the previous trip’s members or results (mocked database)', () => {
    const { serverSends, switchTrip, actions } = setup(10);
    loadList(serverSends);
    typeQuery('new');
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
    });
    expect(screen.getByText('carl_collab')).toBeTruthy();
    expect(screen.getByText('newbie_nora')).toBeTruthy();

    actions.length = 0;
    switchTrip(20);
    expect(actions.map((a) => a.type)).toEqual([COLLABORATORS_RESET, FETCH_COLLABORATORS]);
    expect(actions[0].payload).toEqual({ tripId: 20 });
    expect(screen.queryByText('carl_collab')).toBeNull();
    expect(screen.queryByText('newbie_nora')).toBeNull();
    expect(screen.getByText(/Loading collaborators/)).toBeTruthy();

    // Late responses for trip 10 change nothing.
    loadList(serverSends, { tripId: 10 });
    serverSends({
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
    });
    expect(screen.queryByText('carl_collab')).toBeNull();
    expect(screen.queryByText('newbie_nora')).toBeNull();
    expect(screen.getByText(/Loading collaborators/)).toBeTruthy();

    loadList(serverSends, { tripId: 20, membershipVersion: 2, collaborators: [] });
    expect(screen.getByText('No collaborators yet')).toBeTruthy();
    expect(searchBox().value).toBe('');
  });

  it('shows a loading state and fetches nothing without a trip id (mocked database)', () => {
    const { ofType } = setup(null);
    expect(ofType(FETCH_COLLABORATORS)).toHaveLength(0);
    expect(screen.getByText(/Loading collaborators/)).toBeTruthy();
  });
});
