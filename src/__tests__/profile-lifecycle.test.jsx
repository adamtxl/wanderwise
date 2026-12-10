// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import axios from 'axios';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ProtectedRoute from '../components/ProtectedRoute/ProtectedRoute';
import UserPage from '../components/UserPage/UserPage';
import store from '../redux/store';

const A = {
  id: 1,
  username: 'ana',
  first_name: 'Ana',
  last_name: 'A',
  email: 'a@example.test',
  email_verified: false,
};
const B = {
  id: 2,
  username: 'bo',
  first_name: 'Bo',
  last_name: 'B',
  email: 'b@example.test',
  email_verified: false,
};

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { resolve, promise };
};

const mountProfile = () =>
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/user']}>
        <Routes>
          <Route element={<ProtectedRoute />}>
            <Route path="/user" element={<UserPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </Provider>
  );

afterEach(() => {
  cleanup();
  store.dispatch({ type: 'UNSET_USER' });
  vi.restoreAllMocks();
});

describe('mounted profile with the configured store, router and sagas', () => {
  it.each(['name', 'email'])(
    'reconciles a shared-session change before another %s save',
    async (section) => {
      let authenticated = A;
      const session = deferred();
      const profile = deferred();
      const get = vi.spyOn(axios, 'get').mockImplementation((url) => {
        if (url === '/api/user') return session.promise;
        if (url !== '/api/user/profile') throw new Error('Unexpected GET');
        return authenticated === A ? Promise.resolve({ data: A }) : profile.promise;
      });
      const put = vi.spyOn(axios, 'put').mockImplementation(async (_url, _body, config) => {
        if (config.headers['X-Expected-User-Id'] !== String(authenticated.id)) {
          throw new axios.AxiosError(
            'Precondition failed',
            'ERR_BAD_REQUEST',
            config,
            {},
            {
              status: 412,
              data: { code: 'ACCOUNT_CHANGED' },
            }
          );
        }
        return { data: authenticated };
      });
      store.dispatch({ type: 'SET_USER', payload: A });
      mountProfile();
      await screen.findByDisplayValue(A.email);
      authenticated = B; // The displayed tab has not observed the other tab's login.
      fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Draft A' } });
      fireEvent.change(screen.getByLabelText('Current password'), {
        target: { value: 'fixture password' },
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: section === 'name' ? 'Save name' : 'Save email' })
        );
      });
      expect(put.mock.calls[0][2].headers['X-Expected-User-Id']).toBe('1');
      expect(get).toHaveBeenCalledWith('/api/user', expect.any(Object));
      expect(store.getState().profile.data).toBeNull();
      expect(screen.queryByLabelText('Current password')).toBeNull();
      store.dispatch({
        type: 'UPDATE_PROFILE_EMAIL',
        payload: { email: null, currentPassword: 'fixture password' },
      });
      expect(put).toHaveBeenCalledTimes(1);

      await act(async () => session.resolve({ data: B }));
      expect(get.mock.calls.filter(([url]) => url === '/api/user/profile')).toHaveLength(2);
      expect(screen.getByLabelText('First name').value).toBe('');
      expect(screen.getByLabelText('Current password').value).toBe('');
      expect(screen.getByRole('button', { name: 'Save name' }).disabled).toBe(true);
      await act(async () => profile.resolve({ data: B }));
      expect(screen.getByLabelText('First name').value).toBe(B.first_name);
      expect(screen.getByLabelText('Email address').value).toBe(B.email);
      expect(screen.getByRole('button', { name: 'Save name' }).disabled).toBe(false);
    }
  );

  it('announces the accepted email removal after navigating away and remounting', async () => {
    const save = deferred();
    vi.spyOn(axios, 'get').mockResolvedValue({ data: A });
    const put = vi.spyOn(axios, 'put').mockReturnValue(save.promise);
    store.dispatch({ type: 'SET_USER', payload: A });
    const first = mountProfile();
    await screen.findByDisplayValue(A.email);
    fireEvent.change(screen.getByLabelText('Current password'), {
      target: { value: 'fixture password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove email' }));
    expect(put.mock.calls[0][1].email).toBeNull();
    first.unmount();
    mountProfile();
    await screen.findByDisplayValue(A.email);
    expect(screen.getByRole('button', { name: 'Remove email' }).disabled).toBe(true);
    await act(async () => save.resolve({ data: { ...A, email: null } }));
    expect(screen.getByText('Your email was removed.').getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByRole('button', { name: 'Remove email' })).toBeNull();
  });
});
