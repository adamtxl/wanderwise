// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import axios from 'axios';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import LandingPage from '../components/LandingPage/LandingPage';
import store from '../redux/store';

afterEach(() => {
  cleanup();
  store.dispatch({ type: 'CLEAR_REGISTRATION_ERROR' });
  vi.restoreAllMocks();
});

describe('landing page registration errors', () => {
  it('announces a duplicate-email rejection from the server as an alert', async () => {
    const post = vi.spyOn(axios, 'post').mockRejectedValue({
      response: {
        status: 409,
        data: { code: 'EMAIL_TAKEN', message: 'That email address is already in use' },
      },
    });

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <LandingPage />
        </MemoryRouter>
      </Provider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create Account' }));
    fireEvent.change(screen.getByPlaceholderText('Choose a username'), {
      target: { value: 'new_user' },
    });
    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'taken@example.test' },
    });
    fireEvent.change(screen.getByPlaceholderText('Create a password'), {
      target: { value: 'pw' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Begin Your Journey/ }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      'That email address is already registered. Use a different email.'
    );
    expect(alert.textContent).not.toMatch(/Username already exists/);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/api/user/register');
  });
});
