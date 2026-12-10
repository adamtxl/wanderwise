import React, { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate } from 'react-router-dom';

import { isProfileReady, pendingProfileWrite } from '../../redux/reducers/profile.reducer';
import { charLength, isValidEmail, normalizeEmail } from '../../utils/email';
import LogOutButton from '../LogOutButton/LogOutButton';
import './UserPage.css';

const MAX_NAME_LENGTH = 255;

const EMAIL_SUCCESS = {
  removed: 'Your email was removed.',
  verified: 'Your email was saved.',
  unverified: 'Your email was saved. It is unverified for now.',
};

const ERROR_MESSAGES = {
  INVALID_NAME: `Names can be at most ${MAX_NAME_LENGTH} characters.`,
  INVALID_EMAIL: 'Enter a valid email address, like name@example.com.',
  EMAIL_TAKEN: 'That email address is already used by another account.',
  CURRENT_PASSWORD_REQUIRED: 'Enter your current password to change your email.',
  INVALID_PASSWORD: 'That password is incorrect. Please try again.',
  TOO_MANY_ATTEMPTS: 'Too many attempts. Please wait and try again later.',
  UNKNOWN: 'Something went wrong. Please try again.',
};

// Errors about the password field; everything else on the email form is
// shown on the email field.
const PASSWORD_ERRORS = ['CURRENT_PASSWORD_REQUIRED', 'INVALID_PASSWORD', 'TOO_MANY_ATTEMPTS'];

const messageFor = (code) => ERROR_MESSAGES[code] || ERROR_MESSAGES.UNKNOWN;

function UserPage() {
  const user = useSelector((store) => store.user);
  const profileState = useSelector((store) => store.profile);
  if (!user.isAuthenticated) return null;
  return <ProfileForm key={profileState.epoch} user={user} profileState={profileState} />;
}

function ProfileForm({ user, profileState }) {
  const { data: profile, status, error } = profileState;
  const dispatch = useDispatch();
  const navigate = useNavigate();

  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [localNameError, setLocalNameError] = useState(null);
  const [localEmailError, setLocalEmailError] = useState(null);

  useEffect(() => {
    dispatch({ type: 'CLEAR_PROFILE_STATUS' });
    dispatch({ type: 'FETCH_PROFILE' });
  }, [dispatch]);

  // Editing is allowed only once this account's profile has loaded
  // successfully. Until then (loading, failed, or data from another account)
  // the forms are disabled, so a save can never send blank values for fields
  // that were simply not loaded yet.
  const profileLoaded = isProfileReady(profileState, user);
  const savedFirstName = profile?.first_name ?? '';
  const savedLastName = profile?.last_name ?? '';
  const savedEmail = profile?.email ?? null;

  // Fill each form from the saved profile when its values change.
  useEffect(() => {
    if (profileLoaded) {
      setFirstName(savedFirstName);
      setLastName(savedLastName);
    }
  }, [profileLoaded, savedFirstName, savedLastName]);

  useEffect(() => {
    if (profileLoaded) {
      setEmail(savedEmail ?? '');
    }
  }, [profileLoaded, savedEmail]);

  // Clear the password once the email change has been saved.
  useEffect(() => {
    if (status.email === 'saved') {
      setCurrentPassword('');
    }
  }, [status.email]);

  const username = profileLoaded ? profile.username : user.username;
  const emailVerified = profileLoaded && profile.email_verified === true;

  let savedEmailText = 'Loading…';
  if (profileLoaded) {
    savedEmailText = savedEmail || 'None';
  } else if (status.load === 'error') {
    savedEmailText = 'Unavailable';
  }

  const nameErrorCode = localNameError || (status.name === 'error' ? error.name : null);
  const emailErrorCode = localEmailError || (status.email === 'error' ? error.email : null);
  const passwordFieldError =
    emailErrorCode && PASSWORD_ERRORS.includes(emailErrorCode) ? emailErrorCode : null;
  const emailFieldError = emailErrorCode && !passwordFieldError ? emailErrorCode : null;

  const nameSuccess = status.name === 'saved' ? 'Your name was saved.' : '';
  const emailSuccess = status.email === 'saved' ? EMAIL_SUCCESS[profileState.emailSaveResult] : '';

  const nameSaving = !!pendingProfileWrite(profileState, 'name');
  const emailSaving = !!pendingProfileWrite(profileState, 'email');
  const nameDisabled = !profileLoaded || nameSaving;
  const emailDisabled = !profileLoaded || emailSaving;

  const submitName = (event) => {
    event.preventDefault();
    setLocalNameError(null);
    if (nameDisabled) {
      return;
    }
    // Characters, the way the server and PostgreSQL count them.
    if (
      charLength(firstName.trim()) > MAX_NAME_LENGTH ||
      charLength(lastName.trim()) > MAX_NAME_LENGTH
    ) {
      setLocalNameError('INVALID_NAME');
      return;
    }
    dispatch({
      type: 'UPDATE_PROFILE_NAME',
      meta: { epoch: profileState.epoch },
      payload: { first_name: firstName, last_name: lastName },
    });
  };

  const submitEmail = (remove) => {
    setLocalEmailError(null);
    if (emailDisabled) {
      return;
    }
    const value = remove ? '' : email.trim();

    if (!currentPassword) {
      setLocalEmailError('CURRENT_PASSWORD_REQUIRED');
      return;
    }
    if (value && !isValidEmail(normalizeEmail(value))) {
      setLocalEmailError('INVALID_EMAIL');
      return;
    }

    dispatch({
      type: 'UPDATE_PROFILE_EMAIL',
      meta: { epoch: profileState.epoch },
      payload: { email: value || null, currentPassword },
    });
  };

  const onEmailSubmit = (event) => {
    event.preventDefault();
    submitEmail(false);
  };

  return (
    <div className="up-wrapper">
      <div className="up-avatar" aria-hidden="true">
        {username?.[0]?.toUpperCase()}
      </div>

      <h1 className="up-name">My Profile</h1>
      <div className="up-username">@{username}</div>

      {status.load === 'loading' && !profileLoaded && (
        <p className="up-hint" aria-live="polite">
          Loading your profile…
        </p>
      )}

      {status.load === 'error' && (
        <p className="up-error" role="alert">
          We couldn&apos;t load your profile. Please refresh the page.
        </p>
      )}

      <div className="up-card">
        <div className="up-card-label">Account Details</div>
        <div className="up-detail">
          <span className="up-detail-label">Username</span>
          <span className="up-detail-value">{username}</span>
        </div>
        <div className="up-detail">
          <span className="up-detail-label">Email</span>
          <span className="up-detail-value">{savedEmailText}</span>
        </div>
      </div>

      <form className="up-card up-form" onSubmit={submitName} noValidate>
        <h2 className="up-card-label">Name</h2>
        <div className="up-field">
          <label htmlFor="up-first-name">First name</label>
          <input
            id="up-first-name"
            className="up-input"
            type="text"
            autoComplete="given-name"
            disabled={nameDisabled}
            value={firstName}
            onChange={(event) => setFirstName(event.target.value)}
            aria-invalid={nameErrorCode ? 'true' : undefined}
            aria-describedby={nameErrorCode ? 'up-name-error' : undefined}
          />
        </div>
        <div className="up-field">
          <label htmlFor="up-last-name">Last name</label>
          <input
            id="up-last-name"
            className="up-input"
            type="text"
            autoComplete="family-name"
            disabled={nameDisabled}
            value={lastName}
            onChange={(event) => setLastName(event.target.value)}
            aria-invalid={nameErrorCode ? 'true' : undefined}
            aria-describedby={nameErrorCode ? 'up-name-error' : undefined}
          />
        </div>
        {nameErrorCode && (
          <p id="up-name-error" className="up-error" role="alert">
            {messageFor(nameErrorCode)}
          </p>
        )}
        <p className="up-success" aria-live="polite">
          {nameSuccess}
        </p>
        <button type="submit" className="btn-up-primary" disabled={nameDisabled}>
          {nameSaving ? 'Saving…' : 'Save name'}
        </button>
      </form>

      <form className="up-card up-form" onSubmit={onEmailSubmit} noValidate>
        <h2 className="up-card-label">
          Email
          {profileLoaded && savedEmail && !emailVerified && (
            <span className="up-badge">Unverified</span>
          )}
        </h2>
        <div className="up-field">
          <label htmlFor="up-email">Email address</label>
          <input
            id="up-email"
            className="up-input"
            type="email"
            autoComplete="email"
            disabled={emailDisabled}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            aria-invalid={emailFieldError ? 'true' : undefined}
            aria-describedby={emailFieldError ? 'up-email-error' : undefined}
          />
          {emailFieldError && (
            <p id="up-email-error" className="up-error" role="alert">
              {messageFor(emailFieldError)}
            </p>
          )}
        </div>
        <div className="up-field">
          <label htmlFor="up-current-password">Current password</label>
          <input
            id="up-current-password"
            className="up-input"
            type="password"
            autoComplete="current-password"
            disabled={emailDisabled}
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            aria-invalid={passwordFieldError ? 'true' : undefined}
            aria-describedby={
              passwordFieldError ? 'up-password-error up-password-hint' : 'up-password-hint'
            }
          />
          <p id="up-password-hint" className="up-hint">
            Required to add, change or remove your email.
          </p>
          {passwordFieldError && (
            <p id="up-password-error" className="up-error" role="alert">
              {messageFor(passwordFieldError)}
            </p>
          )}
        </div>
        <p className="up-success" aria-live="polite">
          {emailSuccess}
        </p>
        <div className="up-form-actions">
          <button type="submit" className="btn-up-primary" disabled={emailDisabled}>
            {emailSaving ? 'Saving…' : 'Save email'}
          </button>
          {profileLoaded && savedEmail && (
            <button
              type="button"
              className="btn-up-ghost"
              disabled={emailDisabled}
              onClick={() => submitEmail(true)}
            >
              Remove email
            </button>
          )}
        </div>
      </form>

      <div className="up-actions">
        <button className="btn-up-primary" onClick={() => navigate('/trips')}>
          View My Trips →
        </button>
        <LogOutButton className="btn-up-ghost" />
      </div>
    </div>
  );
}

export default UserPage;
