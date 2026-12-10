import { inspect } from 'node:util';

import axios from 'axios';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { applyMiddleware, createStore } from 'redux';
import createSagaMiddleware from 'redux-saga';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import UserPage from '../components/UserPage/UserPage.jsx';
import profileReducer, { isProfileReady } from '../redux/reducers/profile.reducer.js';
import rootReducer from '../redux/reducers/_root.reducer.js';
import rootSaga from '../redux/sagas/_root.saga.js';
import { REDACTED, redactForLog } from '../utils/redactForLog.js';

// Frontend regression tests for My Profile state. HTTP calls are replaced with
// Vitest spies on the shared axios instance that return promises the test
// resolves itself, so the order of responses is fully controlled (no sleeps).

const PASSWORD = 'correct horse battery staple';

const USER_A = { id: 1, username: 'ana', email: 'ana@example.com', admin: false };
const USER_B = { id: 2, username: 'bo', email: 'bo@example.com', admin: false };

const profileOf = (user, overrides = {}) => ({
  id: user.id,
  username: user.username,
  first_name: null,
  last_name: null,
  email: user.email,
  email_verified: false,
  ...overrides,
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

// Lets pending saga steps run after a promise settles.
const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
};

const makeStore = (extraMiddleware = []) => {
  const sagaMiddleware = createSagaMiddleware();
  const store = createStore(rootReducer, applyMiddleware(sagaMiddleware, ...extraMiddleware));
  const task = sagaMiddleware.run(rootSaga);
  return { store, task };
};

// Each axios call returns a new deferred, recorded in order per URL.
let calls;
const pendingFor = (method, url, index = 0) =>
  calls.filter((call) => call.method === method && call.url === url)[index];

let task;

beforeEach(() => {
  calls = [];
  const record = (method) => (url, body) => {
    const d = deferred();
    calls.push({ method, url, body, ...d });
    return d.promise;
  };
  vi.spyOn(axios, 'get').mockImplementation(record('get'));
  vi.spyOn(axios, 'put').mockImplementation(record('put'));
  vi.spyOn(axios, 'post').mockImplementation(record('post'));
});

afterEach(() => {
  if (task) task.cancel();
  task = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const setup = () => {
  const made = makeStore();
  task = made.task;
  return made.store;
};

const loadAs = async (store, user, profile = profileOf(user)) => {
  store.dispatch({ type: 'SET_USER', payload: user });
  store.dispatch({ type: 'FETCH_PROFILE' });
  const call = calls[calls.length - 1];
  call.resolve({ data: profile });
  await flush();
};

describe('log redaction (finding 1)', () => {
  it('redacts passwords and emails at any depth without changing the input', () => {
    const action = {
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'new@example.com', currentPassword: PASSWORD },
    };
    const copy = redactForLog(action);
    expect(copy).toEqual({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: REDACTED, currentPassword: REDACTED },
    });
    expect(action.payload.currentPassword).toBe(PASSWORD);

    const state = {
      user: { id: 1, email: 'ana@example.com', email_verified: false },
      profile: { data: { id: 1, email: 'ana@example.com', first_name: 'Ana' } },
      list: [{ password: 'x', name: 'keep' }],
    };
    expect(redactForLog(state)).toEqual({
      user: { id: 1, email: REDACTED, email_verified: false },
      profile: { data: { id: 1, email: REDACTED, first_name: 'Ana' } },
      list: [{ password: REDACTED, name: 'keep' }],
    });
  });

  it('keeps null and missing values so the logs still show whether an email exists', () => {
    expect(redactForLog({ email: null, password: undefined })).toEqual({
      email: null,
      password: undefined,
    });
  });

  it('keeps production-mode reducer and automatic-login error output free of credentials', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    const logs = ['log', 'info', 'debug', 'warn', 'error', 'group', 'groupCollapsed'].map(
      (method) => vi.spyOn(globalThis.console, method)
    );
    const { default: store } = await import('../redux/store.js');
    const credentials = { username: 'fixture', password: PASSWORD, email: USER_A.email };
    store.dispatch({ type: 'REGISTER', payload: credentials });
    pendingFor('post', '/api/user/register').resolve({ status: 201 });
    await flush();
    const login = pendingFor('post', '/api/user/login');
    expect(login.body).toEqual({ username: credentials.username, password: PASSWORD });
    login.reject(
      new axios.AxiosError('Network Error', 'ERR_NETWORK', { data: JSON.stringify(credentials) })
    );
    await flush();
    expect(store.getState().errors.loginMessage).toContain('Something went wrong');
    const text = inspect(
      logs.map((spy) => spy.mock.calls),
      { depth: null, maxArrayLength: null }
    );
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(USER_A.email);
    expect(text).not.toContain('prev state');
  });

  it('redacts repeated objects, arrays and cycles without retaining original references', () => {
    const account = { email: USER_A.email, passwordHash: PASSWORD };
    const group = [account, account];
    const record = { account, group, again: group };
    account.parent = record;
    group.push(group);
    const copy = redactForLog(record);
    expect(copy.account).not.toBe(account);
    expect(copy.group).not.toBe(group);
    expect(inspect(copy, { depth: null })).not.toContain(PASSWORD);
    expect(inspect(copy, { depth: null })).not.toContain(USER_A.email);
    expect(JSON.stringify(copy)).toContain(REDACTED);
  });

  it('never prints the password or any email through the configured logger', async () => {
    const methods = [
      'log',
      'info',
      'warn',
      'error',
      'debug',
      'trace',
      'dir',
      'table',
      'group',
      'groupCollapsed',
      'groupEnd',
    ];
    const output = methods.map((method) => vi.spyOn(globalThis.console, method));
    vi.stubEnv('NODE_ENV', 'development');
    vi.resetModules();
    const { default: store } = await import('../redux/store.js');

    await loadAs(store, USER_A);
    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'new@example.com', currentPassword: PASSWORD },
    });
    pendingFor('put', '/api/user/profile/email').resolve({
      data: profileOf(USER_A, { email: 'new@example.com' }),
    });
    await flush();

    // The real state still has the data; only the logs are redacted.
    expect(store.getState().profile.data.email).toBe('new@example.com');
    const credentials = {
      username: 'new-user',
      email: 'register@example.test',
      password: PASSWORD,
    };
    store.dispatch({ type: 'REGISTER', payload: credentials });
    pendingFor('post', '/api/user/register').resolve({ status: 201 });
    await flush();
    const config = { data: JSON.stringify(credentials) };
    pendingFor('post', '/api/user/login').reject(
      new axios.AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, {}, { status: 401, config })
    );
    await flush();
    expect(store.getState().errors.loginMessage).toMatch(/didn't match/);

    store.dispatch({ type: 'FETCH_COLLABORATORS', payload: { tripId: 5 } });
    pendingFor('get', '/api/collaborators/5').reject(
      new axios.AxiosError('Could not load collaborators', 'ERR_NETWORK', {
        data: JSON.stringify(credentials),
      })
    );
    await flush();
    expect(store.getState().collaboratorsReducer.listError).toBe('Could not load collaborators.');

    const privateFields = { passwordHash: 'fixture-hash-004', email: USER_B.email };
    const shared = [privateFields];
    privateFields.loop = shared;
    store.dispatch({ type: 'SET_PACKING_LIST', payload: [shared, shared] });
    const text = inspect(
      output.map((spy) => spy.mock.calls),
      {
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
        customInspect: false,
      }
    );
    expect(text).toContain('prev state');
    expect(text).toContain('next state');
    expect(text).not.toContain(credentials.email);
    expect(text).not.toContain(privateFields.passwordHash);
    expect(text).not.toContain(USER_B.email);
    expect(text).toContain('UPDATE_PROFILE_EMAIL');
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain('ana@example.com');
    expect(text).not.toContain('new@example.com');
  });
});

describe('editing waits for a successful load (finding 3)', () => {
  const render = (store) =>
    renderToString(
      createElement(Provider, { store }, createElement(MemoryRouter, null, createElement(UserPage)))
    );

  // The submit buttons and inputs of the two profile forms.
  const controls = (html) => {
    const tags = html.match(/<(input|button)[^>]*>/g) || [];
    return tags.filter((tag) =>
      /id="up-(first-name|last-name|email|current-password)"|type="submit"/.test(tag)
    );
  };

  it('is not ready before the profile has loaded', () => {
    const store = setup();
    store.dispatch({ type: 'SET_USER', payload: USER_A });
    store.dispatch({ type: 'FETCH_PROFILE' });

    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(false);
    const html = render(store);
    const tags = controls(html);
    expect(tags.length).toBe(6);
    expect(tags.every((tag) => /disabled=""/.test(tag))).toBe(true);
    expect(html).not.toContain('>None<');
  });

  it('stays disabled after a failed load', async () => {
    const store = setup();
    store.dispatch({ type: 'SET_USER', payload: USER_A });
    store.dispatch({ type: 'FETCH_PROFILE' });
    calls[0].reject({ response: { status: 500, data: { code: 'SERVER_ERROR' } } });
    await flush();

    const { profile, user } = store.getState();
    expect(profile.status.load).toBe('error');
    expect(isProfileReady(profile, user)).toBe(false);
    const html = render(store);
    expect(controls(html).every((tag) => /disabled=""/.test(tag))).toBe(true);
    expect(html).toContain('Unavailable');
  });

  it('enables editing once the signed-in account profile has loaded', async () => {
    const store = setup();
    await loadAs(store, USER_A);

    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(true);
    const tags = controls(render(store));
    expect(tags.length).toBe(6);
    expect(tags.some((tag) => /disabled=""/.test(tag))).toBe(false);
  });

  it('disables editing again while a reload runs and after it fails', async () => {
    const store = setup();
    await loadAs(store, USER_A);

    // The page is opened again: earlier data is still in the store.
    store.dispatch({ type: 'CLEAR_PROFILE_STATUS' });
    store.dispatch({ type: 'FETCH_PROFILE' });
    expect(store.getState().profile.data).not.toBeNull();
    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(false);
    expect(controls(render(store)).every((tag) => /disabled=""/.test(tag))).toBe(true);

    pendingFor('get', '/api/user/profile', 1).reject({ response: { status: 500 } });
    await flush();
    expect(store.getState().profile.status.load).toBe('error');
    expect(controls(render(store)).every((tag) => /disabled=""/.test(tag))).toBe(true);
  });

  it('is not ready when the loaded profile is for another account', () => {
    const profileState = {
      status: { load: 'loaded' },
      data: { id: USER_A.id },
    };
    expect(isProfileReady(profileState, USER_B)).toBe(false);
    expect(isProfileReady(profileState, {})).toBe(false);
  });
});

describe('late responses after logout or account switch (finding 4)', () => {
  it('drops a profile response that arrives after logout', async () => {
    const store = setup();
    store.dispatch({ type: 'SET_USER', payload: USER_A });
    store.dispatch({ type: 'FETCH_PROFILE' });
    store.dispatch({ type: 'UNSET_USER' });

    calls[0].resolve({ data: profileOf(USER_A) });
    await flush();

    const { profile } = store.getState();
    expect(profile.data).toBeNull();
    expect(profile.status.load).toBe('idle');
  });

  it('never shows account A data to account B, even while B loads or after B fails', async () => {
    const store = setup();
    store.dispatch({ type: 'SET_USER', payload: USER_A });
    store.dispatch({ type: 'FETCH_PROFILE' });
    store.dispatch({ type: 'UNSET_USER' });
    store.dispatch({ type: 'SET_USER', payload: USER_B });

    // A's late response arrives during B's session.
    calls[0].resolve({ data: profileOf(USER_A) });
    await flush();
    expect(store.getState().profile.data).toBeNull();

    store.dispatch({ type: 'FETCH_PROFILE' });
    calls[1].reject({ response: { status: 500 } });
    await flush();
    expect(store.getState().profile.data).toBeNull();
    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(false);
  });

  it('drops responses from an earlier session of the same account (A to B to A)', async () => {
    const store = setup();
    await loadAs(store, USER_A);

    // Session 1 of A: an email save is still in flight.
    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'old-session@example.com', currentPassword: PASSWORD },
    });
    const staleSave = pendingFor('put', '/api/user/profile/email');

    store.dispatch({ type: 'UNSET_USER' });
    store.dispatch({ type: 'SET_USER', payload: USER_B });
    store.dispatch({ type: 'UNSET_USER' });
    store.dispatch({ type: 'SET_USER', payload: USER_A });

    // Session 2 of A loads its profile.
    store.dispatch({ type: 'FETCH_PROFILE' });
    calls[calls.length - 1].resolve({
      data: profileOf(USER_A, { email: 'current@example.com' }),
    });
    await flush();
    expect(store.getState().profile.data.email).toBe('current@example.com');

    // Session 1's save finishes late: it must not change session 2's view.
    staleSave.resolve({ data: profileOf(USER_A, { email: 'old-session@example.com' }) });
    await flush();
    const { profile } = store.getState();
    expect(profile.data.email).toBe('current@example.com');
    expect(profile.status.email).toBe('idle');
  });

  it('switching accounts without a logout also clears the profile', async () => {
    const store = setup();
    await loadAs(store, USER_A);
    store.dispatch({ type: 'SET_USER', payload: USER_B });
    expect(store.getState().profile.data).toBeNull();
  });

  it('a refresh of the same account (FETCH_USER result) keeps the profile', async () => {
    const store = setup();
    await loadAs(store, USER_A);
    store.dispatch({ type: 'SET_USER', payload: { ...USER_A, first_name: 'Ana' } });
    expect(store.getState().profile.data).not.toBeNull();
    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(true);
  });
});

describe('profile reducer epoch rule (finding 4)', () => {
  const started = (epoch, seq, section = 'load') => ({
    type: 'SET_PROFILE_STATUS',
    payload: { section, status: section === 'load' ? 'loading' : 'saving' },
    meta: { epoch, seq, section },
  });

  it('ignores every saga action whose epoch is not the current one', () => {
    let state = profileReducer(undefined, { type: 'SET_USER', payload: USER_A });
    const staleEpoch = state.epoch - 1;
    const before = state;

    state = profileReducer(state, started(staleEpoch, 1_000_000));
    state = profileReducer(state, {
      type: 'SET_PROFILE',
      payload: profileOf(USER_A),
      meta: { epoch: staleEpoch, seq: 1_000_000, section: 'load' },
    });
    state = profileReducer(state, {
      type: 'SET_PROFILE_ERROR',
      payload: { section: 'load', code: 'UNKNOWN' },
      meta: { epoch: staleEpoch, seq: 1_000_000, section: 'load' },
    });
    expect(state).toBe(before);
  });

  it('moves the epoch on logout and on a change of account, not on a same-account refresh', () => {
    let state = profileReducer(undefined, { type: 'SET_USER', payload: USER_A });
    const first = state.epoch;
    state = profileReducer(state, { type: 'SET_USER', payload: { ...USER_A } });
    expect(state.epoch).toBe(first);
    state = profileReducer(state, { type: 'UNSET_USER' });
    expect(state.epoch).toBe(first + 1);
    state = profileReducer(state, { type: 'SET_USER', payload: USER_B });
    expect(state.epoch).toBe(first + 2);
    state = profileReducer(state, { type: 'SET_USER', payload: USER_A });
    expect(state.epoch).toBe(first + 3);
  });
});

describe('out-of-order responses (finding 5)', () => {
  it('an older name response does not restore an old email after an email change', async () => {
    const store = setup();
    await loadAs(store, USER_A, profileOf(USER_A, { email: 'old@example.com' }));

    store.dispatch({
      type: 'UPDATE_PROFILE_NAME',
      payload: { first_name: 'Ana', last_name: 'Lee' },
    });
    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'new@example.com', currentPassword: PASSWORD },
    });

    // The email save answers first.
    pendingFor('put', '/api/user/profile/email').resolve({
      data: profileOf(USER_A, { email: 'new@example.com' }),
    });
    await flush();
    // Then the name save, whose row still had the old email.
    pendingFor('put', '/api/user/profile').resolve({
      data: profileOf(USER_A, { email: 'old@example.com', first_name: 'Ana', last_name: 'Lee' }),
    });
    await flush();

    const { profile } = store.getState();
    expect(profile.data).toMatchObject({
      email: 'new@example.com',
      first_name: 'Ana',
      last_name: 'Lee',
    });
    expect(profile.status).toMatchObject({ name: 'saved', email: 'saved' });
  });

  it('an older email response does not restore old names after a name change', async () => {
    const store = setup();
    await loadAs(store, USER_A, profileOf(USER_A, { first_name: 'Old' }));

    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'new@example.com', currentPassword: PASSWORD },
    });
    store.dispatch({
      type: 'UPDATE_PROFILE_NAME',
      payload: { first_name: 'New', last_name: null },
    });

    pendingFor('put', '/api/user/profile').resolve({
      data: profileOf(USER_A, { first_name: 'New' }),
    });
    await flush();
    pendingFor('put', '/api/user/profile/email').resolve({
      data: profileOf(USER_A, { email: 'new@example.com', first_name: 'Old' }),
    });
    await flush();

    expect(store.getState().profile.data).toMatchObject({
      email: 'new@example.com',
      first_name: 'New',
    });
  });

  it('a profile load that was in flight during a save does not overwrite the saved value', async () => {
    const store = setup();
    await loadAs(store, USER_A, profileOf(USER_A, { email: 'old@example.com' }));

    // The page is opened again (new load) while an email save is in flight.
    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'new@example.com', currentPassword: PASSWORD },
    });
    store.dispatch({ type: 'FETCH_PROFILE' });

    pendingFor('put', '/api/user/profile/email').resolve({
      data: profileOf(USER_A, { email: 'new@example.com' }),
    });
    await flush();
    // The load read the row before the save committed.
    pendingFor('get', '/api/user/profile', 1).resolve({
      data: profileOf(USER_A, { email: 'old@example.com', first_name: 'Loaded' }),
    });
    await flush();

    const { profile } = store.getState();
    expect(profile.data.email).toBe('new@example.com');
    // The load still fills the group that had no save in flight.
    expect(profile.data.first_name).toBe('Loaded');
    expect(profile.status.load).toBe('loaded');
  });

  it('a failed save leaves the loaded values and lets a later load fill the group', async () => {
    const store = setup();
    await loadAs(store, USER_A, profileOf(USER_A, { email: 'old@example.com' }));

    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: 'new@example.com', currentPassword: 'wrong' },
    });
    pendingFor('put', '/api/user/profile/email').reject({
      response: { status: 403, data: { code: 'INVALID_PASSWORD' } },
    });
    await flush();
    expect(store.getState().profile.error.email).toBe('INVALID_PASSWORD');
    expect(store.getState().profile.data.email).toBe('old@example.com');

    store.dispatch({ type: 'FETCH_PROFILE' });
    pendingFor('get', '/api/user/profile', 1).resolve({
      data: profileOf(USER_A, { email: 'changed-elsewhere@example.com' }),
    });
    await flush();
    expect(store.getState().profile.data.email).toBe('changed-elsewhere@example.com');
  });

  it('only refreshes the session user when the account has not changed', async () => {
    const seen = [];
    const capture = () => (next) => (action) => {
      seen.push(action.type);
      return next(action);
    };
    const made = makeStore([capture]);
    task = made.task;
    const { store } = made;
    await loadAs(store, USER_A);

    // A save that finishes for the current account refreshes the user.
    store.dispatch({ type: 'UPDATE_PROFILE_NAME', payload: { first_name: 'A', last_name: null } });
    pendingFor('put', '/api/user/profile').resolve({ data: profileOf(USER_A) });
    await flush();
    expect(seen.filter((type) => type === 'FETCH_USER')).toHaveLength(1);

    // A save that finishes after logout does not.
    store.dispatch({ type: 'UPDATE_PROFILE_NAME', payload: { first_name: 'B', last_name: null } });
    store.dispatch({ type: 'UNSET_USER' });
    pendingFor('put', '/api/user/profile', 1).resolve({ data: profileOf(USER_A) });
    await flush();
    expect(seen.filter((type) => type === 'FETCH_USER')).toHaveLength(1);
    expect(store.getState().profile.data).toBeNull();
    expect(store.getState().profile.status.name).toBe('idle');
  });
});

describe('session and profile integration with the root saga', () => {
  const beginRefreshAfterSave = async (store) => {
    await loadAs(store, USER_A);
    store.dispatch({
      type: 'UPDATE_PROFILE_NAME',
      payload: { first_name: 'Ana', last_name: 'Lee' },
    });
    pendingFor('put', '/api/user/profile').resolve({ data: profileOf(USER_A) });
    await flush();
    return pendingFor('get', '/api/user');
  };

  it('a save-triggered refresh cannot log a user back in after logout', async () => {
    const store = setup();
    const refresh = await beginRefreshAfterSave(store);
    store.dispatch({ type: 'LOGOUT' });
    pendingFor('post', '/api/user/logout').resolve({});
    await flush();
    refresh.resolve({ data: USER_A });
    await flush();
    expect(store.getState().user.isAuthenticated).toBe(false);
    expect(store.getState().user.email).toBeUndefined();
    expect(store.getState().profile.accountId).toBeNull();
  });

  it('ignores an old fetch while a different username is logging in', async () => {
    const store = setup();
    const refresh = await beginRefreshAfterSave(store);
    store.dispatch({ type: 'LOGIN', payload: { username: USER_B.username, password: PASSWORD } });
    refresh.resolve({ data: USER_A });
    await flush();
    expect(store.getState().user.isAuthenticated).toBe(false);
    expect(store.getState().profile.data).toBeNull();
    pendingFor('post', '/api/user/login').resolve({});
    await flush();
    pendingFor('get', '/api/user', 1).resolve({ data: USER_B });
    await flush();
    expect(store.getState().user.id).toBe(USER_B.id);
    expect(store.getState().profile.accountId).toBe(USER_B.id);
  });

  it.each([
    { journey: 'A to B', switches: [USER_B] },
    { journey: 'A to B to A', switches: [USER_B, USER_A] },
  ])('drops a session refresh across $journey', async ({ switches }) => {
    const store = setup();
    const refresh = await beginRefreshAfterSave(store);
    for (const user of switches) await loadAs(store, user);
    const before = store.getState();
    refresh.resolve({ data: { ...USER_A, email: 'stale@example.test', admin: true } });
    await flush();
    expect(store.getState().user).toEqual(before.user);
    expect(store.getState().profile).toEqual(before.profile);
  });

  it('preserves the new A login when the first A session refresh resolves last', async () => {
    const store = setup();
    const refresh = await beginRefreshAfterSave(store);
    for (const current of [USER_B, USER_A]) {
      store.dispatch({
        type: 'LOGIN',
        payload: { username: current.username, password: PASSWORD },
      });
      calls.at(-1).resolve({ status: 200 });
      await flush();
      expect(calls.at(-1).url).toBe('/api/user');
      calls.at(-1).resolve({ data: current });
      await flush();
      store.dispatch({ type: 'FETCH_PROFILE' });
      calls.at(-1).resolve({ data: profileOf(current) });
      await flush();
    }
    const before = store.getState();
    refresh.resolve({ data: { ...USER_A, admin: true, email: 'obsolete@example.test' } });
    await flush();
    expect(store.getState().user).toBe(before.user);
    expect(store.getState().profile).toBe(before.profile);
  });

  it('accepts only the username that completed login', async () => {
    const store = setup();
    store.dispatch({ type: 'LOGIN', payload: { username: USER_B.username, password: PASSWORD } });
    pendingFor('post', '/api/user/login').resolve({});
    await flush();
    pendingFor('get', '/api/user').resolve({ data: USER_A });
    await flush();
    expect(store.getState().user.isAuthenticated).toBe(false);
    expect(store.getState().profile.data).toBeNull();
  });

  it('clears authentication and profile on a current session 401', async () => {
    const store = setup();
    const refresh = await beginRefreshAfterSave(store);
    refresh.reject({ response: { status: 401 } });
    await flush();
    expect(store.getState().user.isAuthenticated).toBe(false);
    expect(store.getState().profile.data).toBeNull();
  });

  it('settles an unauthorized email write and discards the expired session', async () => {
    const store = setup();
    await loadAs(store, USER_A);
    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: null, currentPassword: PASSWORD },
    });
    pendingFor('put', '/api/user/profile/email').reject({ response: { status: 401 } });
    await flush();
    expect(store.getState().user.isAuthenticated).toBe(false);
    expect(store.getState().profile.data).toBeNull();
    expect(store.getState().profile.pendingWrites).toEqual({});
  });

  it('a late unauthorized save cannot end a newer session', async () => {
    const store = setup();
    await loadAs(store, USER_A);
    store.dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      payload: { email: null, currentPassword: PASSWORD },
    });
    await loadAs(store, USER_B);
    pendingFor('put', '/api/user/profile/email').reject({ response: { status: 401 } });
    await flush();
    expect(store.getState().user.id).toBe(USER_B.id);
    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(true);
  });

  it.each(['successful', 'failed'])(
    'reconciles a %s old write before unlocking A after A to B to A',
    async (outcome) => {
      const store = setup();
      const save = { type: 'UPDATE_PROFILE_NAME', payload: { first_name: 'New', last_name: null } };
      await loadAs(store, USER_A);
      store.dispatch(save);
      await loadAs(store, USER_B);
      store.dispatch(save);
      expect(pendingFor('put', '/api/user/profile', 1)).toBeDefined();
      await loadAs(store, USER_A);
      store.dispatch(save);
      expect(pendingFor('put', '/api/user/profile', 2)).toBeUndefined();
      const old = pendingFor('put', '/api/user/profile');
      if (outcome === 'successful')
        old.resolve({ data: profileOf(USER_A, { first_name: 'Old response' }) });
      else old.reject({ response: { status: 500 } });
      await flush();
      expect(store.getState().profile.data.first_name).toBeNull();
      expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(false);
      store.dispatch(save);
      expect(pendingFor('put', '/api/user/profile', 2)).toBeUndefined();
      const read = pendingFor('get', '/api/user/profile', 3);
      read.resolve({ data: profileOf(USER_A, { first_name: 'Authoritative' }) });
      await flush();
      expect(store.getState().profile.data.first_name).toBe('Authoritative');
      store.dispatch(save);
      expect(pendingFor('put', '/api/user/profile', 2)).toBeDefined();
    }
  );

  it('drops a reconciliation read if the authenticated account changes again', async () => {
    const store = setup();
    await loadAs(store, USER_A);
    store.dispatch({ type: 'UPDATE_PROFILE_NAME', payload: { first_name: 'A', last_name: null } });
    const oldWrite = pendingFor('put', '/api/user/profile');
    await loadAs(store, USER_B);
    await loadAs(store, USER_A);
    oldWrite.resolve({ data: profileOf(USER_A) });
    await flush();
    const read = pendingFor('get', '/api/user/profile', 3);
    store.dispatch({ type: 'SET_USER', payload: USER_B });
    read.resolve({ data: profileOf(USER_A, { first_name: 'Private A' }) });
    await flush();
    expect(store.getState().profile.accountId).toBe(USER_B.id);
    expect(store.getState().profile.data).toBeNull();
    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(false);
  });

  it('rejects an incorrect profile identity even when the correct profile was cached', async () => {
    const store = setup();
    await loadAs(store, USER_A);
    store.dispatch({ type: 'FETCH_PROFILE' });
    pendingFor('get', '/api/user/profile', 1).resolve({ data: profileOf(USER_B) });
    await flush();
    expect(store.getState().profile.status.load).toBe('error');
    expect(isProfileReady(store.getState().profile, store.getState().user)).toBe(false);
    expect(store.getState().profile.data?.email).not.toBe(USER_B.email);
  });

  it.each([
    ['name', 'UPDATE_PROFILE_NAME', '/api/user/profile', { first_name: 'New', last_name: null }],
    [
      'email',
      'UPDATE_PROFILE_EMAIL',
      '/api/user/profile/email',
      { email: null, currentPassword: PASSWORD },
    ],
  ])(
    'keeps the %s write pending across a remount and reload until settlement',
    async (group, type, url, payload) => {
      const store = setup();
      await loadAs(store, USER_A);
      store.dispatch({ type, payload });
      const first = pendingFor('put', url);
      store.dispatch({ type: 'CLEAR_PROFILE_STATUS' });
      store.dispatch({ type: 'FETCH_PROFILE' });
      pendingFor('get', '/api/user/profile', 1).resolve({ data: profileOf(USER_A) });
      await flush();
      expect(store.getState().profile.status[group]).toBe('saving');
      store.dispatch({ type, payload });
      expect(pendingFor('put', url, 1)).toBeUndefined();
      first.reject({ response: { status: 500 } });
      await flush();
      store.dispatch({ type, payload });
      expect(pendingFor('put', url, 1)).toBeDefined();
    }
  );
});

describe('registration during the startup session check', () => {
  it('an anonymous startup 401 allows registration to complete its automatic login', async () => {
    const store = setup();
    store.dispatch({ type: 'FETCH_USER' });
    const credentials = { username: USER_A.username, password: PASSWORD, email: USER_A.email };
    store.dispatch({ type: 'REGISTER', payload: credentials });
    pendingFor('get', '/api/user').reject({ response: { status: 401 } });
    await flush();
    pendingFor('post', '/api/user/register').resolve({ status: 201 });
    await flush();
    const login = pendingFor('post', '/api/user/login');
    expect(login.body).toEqual({ username: USER_A.username, password: PASSWORD });
    login.resolve({ status: 200 });
    await flush();
    pendingFor('get', '/api/user', 1).resolve({ data: USER_A });
    await flush();
    expect(store.getState().user).toMatchObject({ id: USER_A.id, isAuthenticated: true });
  });

  it('an explicit logout supersedes an earlier registration', async () => {
    const store = setup();
    store.dispatch({
      type: 'REGISTER',
      payload: { username: USER_A.username, password: PASSWORD, email: USER_A.email },
    });
    store.dispatch({ type: 'LOGOUT' });
    pendingFor('post', '/api/user/register').resolve({ status: 201 });
    await flush();
    expect(pendingFor('post', '/api/user/login')).toBeUndefined();
  });
});
