/*
  collaborators reducer unit tests. Pure state transitions only: there is no
  network and THE DATABASE IS MOCKED away entirely (server responses are
  represented by hand-written success/failure actions).
*/
import { describe, expect, it } from 'vitest';

import reducer, {
  ADD_COLLABORATOR_STARTED,
  ADD_COLLABORATOR_FAILURE,
  ADD_COLLABORATOR_SUCCESS,
  COLLABORATORS_RESET,
  FETCH_COLLABORATORS,
  FETCH_COLLABORATORS_FAILURE,
  FETCH_COLLABORATORS_SUCCESS,
  REMOVE_COLLABORATOR_FAILURE,
  REMOVE_COLLABORATOR_STARTED,
  REMOVE_COLLABORATOR_SUCCESS,
  SEARCH_COLLABORATOR_USERS,
  SEARCH_COLLABORATOR_USERS_FAILURE,
  SEARCH_COLLABORATOR_USERS_SUCCESS,
  initialState,
} from './collaborators.reducer';

const owner = { id: 1, username: 'olivia_owner' };
const carl = { id: 2, username: 'carl_collab' };
const nora = { id: 4, username: 'newbie_nora' };

const run = (actions, state) => actions.reduce(reducer, state);

const loadedTrip = (tripId = 10) =>
  run([
    { type: COLLABORATORS_RESET, payload: { tripId } },
    { type: FETCH_COLLABORATORS, payload: { tripId } },
    {
      type: FETCH_COLLABORATORS_SUCCESS,
      payload: { tripId, membershipVersion: 1, owner, collaborators: [carl], isOwner: true },
    },
  ]);

describe('collaborators reducer (mocked database)', () => {
  it('starts idle and empty', () => {
    expect(reducer(undefined, { type: '@@INIT' })).toEqual(initialState);
  });

  it('tracks list loading, success and error for the current trip', () => {
    const loading = run([{ type: FETCH_COLLABORATORS, payload: { tripId: 10 } }]);
    expect(loading.listStatus).toBe('loading');
    expect(loading.tripId).toBe(10);

    const loaded = loadedTrip();
    expect(loaded.listStatus).toBe('success');
    expect(loaded.owner).toEqual(owner);
    expect(loaded.collaborators).toEqual([carl]);
    expect(loaded.isOwner).toBe(true);

    const failed = run(
      [
        {
          type: FETCH_COLLABORATORS_FAILURE,
          payload: { tripId: 10, membershipVersion: loading.membershipVersion, error: 'Boom' },
        },
      ],
      loading
    );
    expect(failed.listStatus).toBe('error');
    expect(failed.listError).toBe('Boom');
  });

  it('reset clears collaborator and search state when the trip changes', () => {
    const withSearch = run(
      [
        { type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } },
        {
          type: SEARCH_COLLABORATOR_USERS_SUCCESS,
          payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
        },
      ],
      loadedTrip()
    );
    expect(withSearch.searchResults).toEqual([nora]);

    const reset = reducer(withSearch, { type: COLLABORATORS_RESET, payload: { tripId: 20 } });
    expect(reset).toEqual({
      ...initialState,
      tripId: 20,
      membershipVersion: withSearch.membershipVersion + 1,
    });
  });

  it('ignores late list responses for a different trip', () => {
    const state = run(
      [
        { type: COLLABORATORS_RESET, payload: { tripId: 20 } },
        { type: FETCH_COLLABORATORS, payload: { tripId: 20 } },
      ],
      loadedTrip(10)
    );
    const late = {
      tripId: 10,
      membershipVersion: state.membershipVersion,
      owner,
      collaborators: [carl],
      isOwner: true,
    };
    const failure = { tripId: 10, membershipVersion: state.membershipVersion, error: 'x' };
    expect(reducer(state, { type: FETCH_COLLABORATORS_SUCCESS, payload: late })).toBe(state);
    expect(reducer(state, { type: FETCH_COLLABORATORS_FAILURE, payload: failure })).toBe(state);
  });

  it('treats string and numeric trip ids as the same trip', () => {
    const state = reducer(loadedTrip(10), {
      type: FETCH_COLLABORATORS_SUCCESS,
      payload: { tripId: '10', membershipVersion: 1, owner, collaborators: [], isOwner: false },
    });
    expect(state.collaborators).toEqual([]);
  });

  it.each([COLLABORATORS_RESET, FETCH_COLLABORATORS])(
    'rejects a previous visit’s list success and failure after switching trips with %s',
    (type) => {
      const first = loadedTrip(10);
      const returned = run(
        [
          { type, payload: { tripId: 20 } },
          { type, payload: { tripId: '10' } },
          { type: FETCH_COLLABORATORS, payload: { tripId: '10' } },
        ],
        first
      );
      expect(returned.membershipVersion).toBeGreaterThan(first.membershipVersion);
      const stale = { tripId: 10, membershipVersion: first.membershipVersion };
      expect(
        reducer(returned, {
          type: FETCH_COLLABORATORS_SUCCESS,
          payload: { ...stale, owner, collaborators: [carl], isOwner: true },
        })
      ).toBe(returned);
      expect(
        reducer(returned, {
          type: FETCH_COLLABORATORS_FAILURE,
          payload: { ...stale, error: 'Previous visit failed' },
        })
      ).toBe(returned);
    }
  );

  it.each(['add', 'remove'])(
    'ignores pre-%s list responses before and after a fresh response',
    (operation) => {
      const loading = reducer(loadedTrip(), { type: FETCH_COLLABORATORS, payload: { tripId: 10 } });
      const changes =
        operation === 'add'
          ? [{ type: ADD_COLLABORATOR_SUCCESS, payload: { tripId: 10, user: nora } }]
          : [
              { type: REMOVE_COLLABORATOR_STARTED, payload: { tripId: 10, userId: carl.id } },
              { type: REMOVE_COLLABORATOR_SUCCESS, payload: { tripId: 10, userId: carl.id } },
            ];
      const changed = run(changes, loading);
      const snapshot = {
        tripId: 10,
        owner,
        isOwner: true,
        collaborators: [carl],
        membershipVersion: loading.membershipVersion,
      };
      const updated = reducer(changed, {
        type: FETCH_COLLABORATORS_SUCCESS,
        payload: {
          ...snapshot,
          membershipVersion: changed.membershipVersion,
          collaborators: changed.collaborators,
        },
      });
      expect(updated.listStatus).toBe('success');
      for (const state of [changed, updated]) {
        expect(reducer(state, { type: FETCH_COLLABORATORS_SUCCESS, payload: snapshot })).toBe(
          state
        );
        expect(
          reducer(state, {
            type: FETCH_COLLABORATORS_FAILURE,
            payload: { ...snapshot, error: 'Late failure' },
          })
        ).toBe(state);
      }
    }
  );

  it('marks search loading only for 3 or more trimmed characters', () => {
    const base = loadedTrip();
    const short = reducer(base, {
      type: SEARCH_COLLABORATOR_USERS,
      payload: { tripId: 10, query: '  ab  ' },
    });
    expect(short.searchStatus).toBe('idle');
    expect(short.searchQuery).toBe('  ab  ');

    const valid = reducer(base, {
      type: SEARCH_COLLABORATOR_USERS,
      payload: { tripId: 10, query: ' abc ' },
    });
    expect(valid.searchStatus).toBe('loading');
  });

  it('applies search success, empty and error states for the current query', () => {
    const searching = reducer(loadedTrip(), {
      type: SEARCH_COLLABORATOR_USERS,
      payload: { tripId: 10, query: 'new' },
    });

    const found = reducer(searching, {
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
    });
    expect(found.searchStatus).toBe('success');
    expect(found.searchResults).toEqual([nora]);

    const empty = reducer(searching, {
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [] },
    });
    expect(empty.searchStatus).toBe('success');
    expect(empty.searchResults).toEqual([]);

    const failed = reducer(searching, {
      type: SEARCH_COLLABORATOR_USERS_FAILURE,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, error: 'Search failed' },
    });
    expect(failed.searchStatus).toBe('error');
    expect(failed.searchError).toBe('Search failed');
  });

  it('ignores search responses for an outdated query or another trip', () => {
    const state = run(
      [
        { type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } },
        { type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'newb' } },
      ],
      loadedTrip()
    );
    const outdated = {
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
    };
    const otherTrip = {
      type: SEARCH_COLLABORATOR_USERS_SUCCESS,
      payload: { tripId: 20, query: 'newb', membershipVersion: 1, results: [nora] },
    };
    const outdatedFailure = {
      type: SEARCH_COLLABORATOR_USERS_FAILURE,
      payload: { tripId: 10, query: 'new', membershipVersion: 1, error: 'x' },
    };
    expect(reducer(state, outdated)).toBe(state);
    expect(reducer(state, otherTrip)).toBe(state);
    expect(reducer(state, outdatedFailure)).toBe(state);
  });

  it('tracks add loading, success and error', () => {
    const searched = run(
      [
        { type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } },
        {
          type: SEARCH_COLLABORATOR_USERS_SUCCESS,
          payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
        },
      ],
      loadedTrip()
    );

    const adding = reducer(searched, {
      type: ADD_COLLABORATOR_STARTED,
      payload: { tripId: 10, userId: nora.id },
    });
    expect(adding.addStatus).toBe('loading');
    expect(adding.addingUserId).toBe(nora.id);

    const added = reducer(adding, {
      type: ADD_COLLABORATOR_SUCCESS,
      payload: { tripId: 10, user: nora },
    });
    expect(added.addStatus).toBe('success');
    expect(added.addedUser).toEqual(nora);
    expect(added.collaborators).toEqual([carl, nora]);
    expect(added.searchResults).toEqual([]);

    const failed = reducer(adding, {
      type: ADD_COLLABORATOR_FAILURE,
      payload: { tripId: 10, userId: nora.id, error: 'Already added' },
    });
    expect(failed.addStatus).toBe('error');
    expect(failed.addError).toBe('Already added');
    expect(failed.collaborators).toEqual([carl]);
  });

  it.each(['add', 'remove'])(
    'rejects older search successes and failures after %s',
    (operation) => {
      const query = 'new';
      const before = reducer(loadedTrip(), {
        type: SEARCH_COLLABORATOR_USERS,
        payload: { tripId: 10, query },
      });
      const changes =
        operation === 'add'
          ? [{ type: ADD_COLLABORATOR_SUCCESS, payload: { tripId: 10, user: nora } }]
          : [
              { type: REMOVE_COLLABORATOR_STARTED, payload: { tripId: 10, userId: carl.id } },
              { type: REMOVE_COLLABORATOR_SUCCESS, payload: { tripId: 10, userId: carl.id } },
            ];
      const changed = run(changes, before);
      expect(changed.searchStatus).toBe('loading');
      const stale = { tripId: 10, query, membershipVersion: before.membershipVersion };
      const current = reducer(changed, {
        type: SEARCH_COLLABORATOR_USERS_SUCCESS,
        payload: { ...stale, membershipVersion: changed.membershipVersion, results: [] },
      });
      expect(current.searchStatus).toBe('success');
      for (const state of [changed, current]) {
        expect(
          reducer(state, {
            type: SEARCH_COLLABORATOR_USERS_SUCCESS,
            payload: { ...stale, results: [nora] },
          })
        ).toBe(state);
        expect(
          reducer(state, {
            type: SEARCH_COLLABORATOR_USERS_FAILURE,
            payload: { ...stale, error: 'Late failure' },
          })
        ).toBe(state);
      }
    }
  );

  it('tracks remove loading, success and error', () => {
    const removing = reducer(loadedTrip(), {
      type: REMOVE_COLLABORATOR_STARTED,
      payload: { tripId: 10, userId: carl.id },
    });
    expect(removing.removeStatus).toBe('loading');
    expect(removing.removingUserId).toBe(carl.id);

    const removed = reducer(removing, {
      type: REMOVE_COLLABORATOR_SUCCESS,
      payload: { tripId: 10, userId: carl.id },
    });
    expect(removed.removeStatus).toBe('success');
    expect(removed.collaborators).toEqual([]);

    const failed = reducer(removing, {
      type: REMOVE_COLLABORATOR_FAILURE,
      payload: { tripId: 10, userId: carl.id, error: 'Nope' },
    });
    expect(failed.removeStatus).toBe('error');
    expect(failed.removeError).toBe('Nope');
    expect(failed.collaborators).toEqual([carl]);
  });

  it('ignores add and remove responses for a different trip', () => {
    const state = loadedTrip(10);
    const actions = [
      { type: ADD_COLLABORATOR_SUCCESS, payload: { tripId: 20, user: nora } },
      { type: ADD_COLLABORATOR_FAILURE, payload: { tripId: 20, userId: 4, error: 'x' } },
      { type: REMOVE_COLLABORATOR_SUCCESS, payload: { tripId: 20, userId: carl.id } },
      { type: REMOVE_COLLABORATOR_FAILURE, payload: { tripId: 20, userId: 2, error: 'x' } },
    ];
    for (const action of actions) {
      expect(reducer(state, action)).toBe(state);
    }
  });
});
