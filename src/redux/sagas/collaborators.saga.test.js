/*
  collaborators saga unit tests. axios is mocked, so no HTTP request is made
  and THE DATABASE IS MOCKED away entirely (server responses are fake
  resolved/rejected axios promises). Timers are faked to test the debounce.
*/
import axios from 'axios';
import { runSaga, stdChannel } from 'redux-saga';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import collaboratorsSaga, { SEARCH_DEBOUNCE_MS } from './collaborators.saga';
import reducer, {
  ADD_COLLABORATOR,
  COLLABORATORS_RESET,
  ADD_COLLABORATOR_FAILURE,
  ADD_COLLABORATOR_SUCCESS,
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
} from '../reducers/collaborators.reducer';

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

const owner = { id: 1, username: 'olivia_owner' };
const carl = { id: 2, username: 'carl_collab' };
const nora = { id: 4, username: 'newbie_nora' };

// Shaped like an axios error carrying the server's { message } body.
const apiError = (message) => {
  const error = new Error('Request failed');
  error.response = { data: { message } };
  return error;
};

// Lets resolved mock promises and the saga steps after them run.
const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

let channel;
let dispatched;
let task;
let panel;

const send = (action) => {
  panel = reducer(panel, action);
  channel.put(action);
};
const ofType = (type) => dispatched.filter((a) => a.type === type);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  channel = stdChannel();
  dispatched = [];
  panel = reducer(undefined, { type: COLLABORATORS_RESET, payload: { tripId: 10 } });
  task = runSaga(
    {
      channel,
      dispatch: (action) => {
        dispatched.push(action);
        send(action);
      },
      getState: () => ({ collaboratorsReducer: panel }),
    },
    collaboratorsSaga
  );
});

afterEach(() => {
  task.cancel();
  vi.useRealTimers();
});

describe('collaborators saga (mocked database, mocked HTTP)', () => {
  it('fetches the list and tags the success with the tripId', async () => {
    axios.get.mockResolvedValue({ data: { owner, collaborators: [carl], isOwner: true } });
    send({ type: FETCH_COLLABORATORS, payload: { tripId: 10 } });
    await flush();

    expect(axios.get).toHaveBeenCalledWith('/api/collaborators/10');
    expect(ofType(FETCH_COLLABORATORS_SUCCESS)).toEqual([
      {
        type: FETCH_COLLABORATORS_SUCCESS,
        payload: { tripId: 10, membershipVersion: 1, owner, collaborators: [carl], isOwner: true },
      },
    ]);
  });

  it('tags a list failure with the tripId and the server message', async () => {
    axios.get.mockRejectedValue(apiError('Trip not found'));
    send({ type: FETCH_COLLABORATORS, payload: { tripId: 10 } });
    await flush();

    expect(ofType(FETCH_COLLABORATORS_FAILURE)).toEqual([
      {
        type: FETCH_COLLABORATORS_FAILURE,
        payload: { tripId: 10, membershipVersion: 1, error: 'Trip not found' },
      },
    ]);
  });

  it('uses takeLatest for fetching, so a superseded trip never reports back', async () => {
    const first = deferred();
    const second = deferred();
    axios.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    send({ type: FETCH_COLLABORATORS, payload: { tripId: 10 } });
    send({ type: FETCH_COLLABORATORS, payload: { tripId: 20 } });
    second.resolve({ data: { owner, collaborators: [], isOwner: false } });
    first.resolve({ data: { owner, collaborators: [carl], isOwner: true } });
    await flush();

    const successes = ofType(FETCH_COLLABORATORS_SUCCESS);
    expect(successes).toHaveLength(1);
    expect(successes[0].payload.tripId).toBe(20);
  });

  it.each(['add', 'remove'])(
    'recovers the authoritative list when a return visit reads before a pending %s commits',
    async (operation) => {
      const adding = operation === 'add';
      const initialMembers = adding ? [] : [nora];
      const currentMembers = adding ? [carl, nora] : [carl];
      const list = (collaborators) => ({ data: { owner, collaborators, isOwner: true } });
      const mutation = deferred();
      const otherTrip = deferred();
      const stale = deferred();
      const fresh = deferred();
      axios.get
        .mockResolvedValueOnce(list(initialMembers))
        .mockReturnValueOnce(otherTrip.promise)
        .mockReturnValueOnce(stale.promise)
        .mockReturnValueOnce(fresh.promise);
      (adding ? axios.post : axios.delete).mockReturnValueOnce(mutation.promise);
      const visit = (tripId) => {
        send({ type: COLLABORATORS_RESET, payload: { tripId } });
        send({ type: FETCH_COLLABORATORS, payload: { tripId } });
      };

      visit(10);
      await flush();
      send({
        type: adding ? ADD_COLLABORATOR : REMOVE_COLLABORATOR,
        payload: { tripId: 10, userId: nora.id },
      });
      visit(20);
      visit('10');
      mutation.resolve({ data: nora });
      await flush();
      stale.resolve(list(initialMembers));
      await flush();
      expect(panel.collaborators).toEqual(adding ? [nora] : []);
      expect(panel.listStatus).toBe('loading');
      expect(axios.get.mock.calls).toEqual([
        ['/api/collaborators/10'],
        ['/api/collaborators/20'],
        ['/api/collaborators/10'],
        ['/api/collaborators/10'],
      ]);
      fresh.resolve(list(currentMembers));
      await flush();
      expect(panel).toMatchObject({
        listStatus: 'success',
        owner,
        isOwner: true,
        collaborators: currentMembers,
      });
    }
  );

  it('restores a pending add on return and permits another add after it finishes', async () => {
    const request = deferred();
    axios.post.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ data: carl });
    const add = (userId) => send({ type: ADD_COLLABORATOR, payload: { tripId: 10, userId } });
    add(nora.id);
    send({ type: COLLABORATORS_RESET, payload: { tripId: 20 } });
    expect(panel.addStatus).toBe('idle');
    send({ type: COLLABORATORS_RESET, payload: { tripId: '10' } });
    expect(panel).toMatchObject({ addStatus: 'loading', addingUserId: nora.id });
    add(carl.id);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(panel.addingUserId).toBe(nora.id);
    request.resolve({ data: nora });
    await flush();
    expect(panel).toMatchObject({ addStatus: 'success', addedUser: nora, addingUserId: null });
    add(carl.id);
    await flush();
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(panel.addedUser).toEqual(carl);
  });

  it('leaves loading when the replacement list request fails and accepts a later retry', async () => {
    const stale = deferred();
    const list = { data: { owner, collaborators: [carl, nora], isOwner: true } };
    axios.get
      .mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(apiError('List unavailable'))
      .mockResolvedValueOnce(list);
    axios.post.mockResolvedValue({ data: nora });
    const fetchList = { type: FETCH_COLLABORATORS, payload: { tripId: 10 } };
    send(fetchList);
    send({ type: ADD_COLLABORATOR, payload: { tripId: 10, userId: nora.id } });
    await flush();
    stale.resolve({ data: { owner, collaborators: [], isOwner: true } });
    await flush();
    expect(panel).toMatchObject({
      listStatus: 'error',
      listError: 'List unavailable',
      collaborators: [nora],
    });
    send(fetchList);
    await flush();
    expect(panel).toMatchObject({
      listStatus: 'success',
      listError: null,
      collaborators: [carl, nora],
    });
  });

  it('debounces search by about 300 ms before calling the API', async () => {
    axios.get.mockResolvedValue({ data: [nora] });
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } });

    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS - 1);
    expect(axios.get).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(SEARCH_DEBOUNCE_MS).toBe(300);
    expect(axios.get).toHaveBeenCalledWith('/api/collaborators/10/search', {
      params: { q: 'new' },
    });
    expect(ofType(SEARCH_COLLABORATOR_USERS_SUCCESS)).toEqual([
      {
        type: SEARCH_COLLABORATOR_USERS_SUCCESS,
        payload: { tripId: 10, query: 'new', membershipVersion: 1, results: [nora] },
      },
    ]);
  });

  it('only sends the latest query when typing within the debounce window', async () => {
    axios.get.mockResolvedValue({ data: [nora] });
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } });
    await vi.advanceTimersByTimeAsync(200);
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'newb' } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    await flush();

    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(axios.get.mock.calls[0][1]).toEqual({ params: { q: 'newb' } });
    expect(ofType(SEARCH_COLLABORATOR_USERS_SUCCESS)[0].payload.query).toBe('newb');
  });

  it('never searches for fewer than 3 trimmed characters', async () => {
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: '  ab  ' } });
    await vi.advanceTimersByTimeAsync(1000);

    // A short query also cancels a pending valid one.
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'abc' } });
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'ab' } });
    await vi.advanceTimersByTimeAsync(1000);
    await flush();

    expect(axios.get).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
  });

  it('sends the trimmed query but reports the raw query back', async () => {
    axios.get.mockResolvedValue({ data: [] });
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: ' new ' } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    await flush();

    expect(axios.get.mock.calls[0][1]).toEqual({ params: { q: 'new' } });
    expect(ofType(SEARCH_COLLABORATOR_USERS_SUCCESS)[0].payload).toEqual({
      tripId: 10,
      query: ' new ',
      membershipVersion: 1,
      results: [],
    });
  });

  it('tags a search failure with the tripId and query', async () => {
    axios.get.mockRejectedValue(apiError('Search must be 3 to 50 characters'));
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    await flush();

    expect(ofType(SEARCH_COLLABORATOR_USERS_FAILURE)).toEqual([
      {
        type: SEARCH_COLLABORATOR_USERS_FAILURE,
        payload: {
          tripId: 10,
          query: 'new',
          membershipVersion: 1,
          error: 'Search must be 3 to 50 characters',
        },
      },
    ]);
  });

  it('adds a collaborator through POST /api/collaborators/:tripId', async () => {
    axios.post.mockResolvedValue({ data: nora });
    send({ type: ADD_COLLABORATOR, payload: { tripId: 10, userId: nora.id } });
    await flush();

    expect(axios.post).toHaveBeenCalledWith('/api/collaborators/10', { userId: nora.id });
    expect(ofType(ADD_COLLABORATOR_SUCCESS)).toEqual([
      { type: ADD_COLLABORATOR_SUCCESS, payload: { tripId: 10, user: nora } },
    ]);
  });

  it('tags an add failure with the tripId, userId and message', async () => {
    axios.post.mockRejectedValue(apiError('User is already a collaborator'));
    send({ type: ADD_COLLABORATOR, payload: { tripId: 10, userId: nora.id } });
    await flush();

    expect(ofType(ADD_COLLABORATOR_FAILURE)[0].payload).toEqual({
      tripId: 10,
      userId: nora.id,
      error: 'User is already a collaborator',
    });
  });

  it('sends one DELETE per trip until it settles and permits a subsequent removal', async () => {
    const first = deferred();
    const second = deferred();
    axios.delete.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const remove = (userId) => send({ type: REMOVE_COLLABORATOR, payload: { tripId: 10, userId } });
    remove(carl.id);
    remove(nora.id);
    remove(carl.id);
    expect(axios.delete.mock.calls).toEqual([['/api/collaborators/10/2']]);
    expect(panel.removingUserId).toBe(carl.id);
    first.resolve({});
    await flush();
    remove(nora.id);
    expect(axios.delete.mock.calls).toEqual([
      ['/api/collaborators/10/2'],
      ['/api/collaborators/10/4'],
    ]);
    send({
      type: REMOVE_COLLABORATOR_FAILURE,
      payload: { tripId: 10, userId: carl.id, error: 'Late error' },
    });
    expect(panel.removeStatus).toBe('loading');
    expect(panel.removingUserId).toBe(nora.id);
    second.resolve({});
    await flush();
    expect(panel.removeStatus).toBe('success');
    expect(ofType(REMOVE_COLLABORATOR_STARTED)).toHaveLength(2);
  });

  it('restores a pending removal when the owner returns to the trip', async () => {
    const request = deferred();
    axios.delete.mockReturnValueOnce(request.promise);
    send({ type: REMOVE_COLLABORATOR, payload: { tripId: 10, userId: carl.id } });
    send({ type: COLLABORATORS_RESET, payload: { tripId: 20 } });
    expect(panel.removeStatus).toBe('idle');
    send({ type: COLLABORATORS_RESET, payload: { tripId: '10' } });
    expect(panel.removeStatus).toBe('loading');
    expect(panel.removingUserId).toBe(carl.id);
    send({ type: REMOVE_COLLABORATOR, payload: { tripId: '10', userId: nora.id } });
    expect(axios.delete).toHaveBeenCalledTimes(1);
    request.resolve({});
    await flush();
    expect(panel.removeStatus).toBe('success');
  });

  it('refreshes the active search after add and remove even when an older lookup finishes last', async () => {
    const stale = deferred();
    axios.get
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [nora] });
    axios.post.mockResolvedValue({ data: nora });
    axios.delete.mockResolvedValue({});
    send({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: 10, query: 'new' } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    send({ type: ADD_COLLABORATOR, payload: { tripId: 10, userId: nora.id } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(panel.searchStatus).toBe('success');
    expect(panel.searchResults).toEqual([]);
    stale.resolve({ data: [nora] });
    await flush();
    expect(panel.searchResults).toEqual([]);
    send({ type: REMOVE_COLLABORATOR, payload: { tripId: 10, userId: nora.id } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(panel.searchResults).toEqual([nora]);
    expect(axios.get.mock.calls).toEqual(
      Array(3).fill(['/api/collaborators/10/search', { params: { q: 'new' } }])
    );
  });

  it('removes a collaborator through DELETE /api/collaborators/:tripId/:userId', async () => {
    axios.delete.mockResolvedValue({ data: { success: true } });
    send({ type: REMOVE_COLLABORATOR, payload: { tripId: 10, userId: carl.id } });
    await flush();

    expect(axios.delete).toHaveBeenCalledWith('/api/collaborators/10/2');
    expect(ofType(REMOVE_COLLABORATOR_SUCCESS)).toEqual([
      { type: REMOVE_COLLABORATOR_SUCCESS, payload: { tripId: 10, userId: carl.id } },
    ]);
  });

  it('tags a remove failure with the tripId, userId and a fallback message', async () => {
    axios.delete.mockRejectedValue(new Error('Network Error'));
    send({ type: REMOVE_COLLABORATOR, payload: { tripId: 10, userId: carl.id } });
    await flush();

    expect(ofType(REMOVE_COLLABORATOR_FAILURE)[0].payload).toEqual({
      tripId: 10,
      userId: carl.id,
      error: 'Could not remove collaborator.',
    });
  });
});
