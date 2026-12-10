import React, { useEffect, useState } from 'react';
import { Alert, Form, Spinner } from 'react-bootstrap';
import { useDispatch, useSelector } from 'react-redux';

import {
  ADD_COLLABORATOR,
  COLLABORATORS_RESET,
  FETCH_COLLABORATORS,
  REMOVE_COLLABORATOR,
  SEARCH_COLLABORATOR_USERS,
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
  initialState,
  sameTrip,
} from '../../redux/reducers/collaborators.reducer';

// Matches the dark input look the add-collaborator field had before.
const searchInputStyle = {
  background: 'rgba(255,255,255,0.06)',
  borderColor: 'rgba(255,255,255,0.1)',
  borderRadius: '8px',
  color: '#f5f0e8',
  fontSize: '0.85rem',
  boxShadow: 'none',
};

const roleLabelStyle = { marginBottom: 0 };

const SHORT_QUERY_HINT = `Type at least ${SEARCH_MIN_LENGTH} characters to search by username.`;

function Avatar({ username }) {
  return <div className="collab-avatar">{username?.[0]?.toUpperCase()}</div>;
}

function StatusLine({ children }) {
  return (
    <p className="collab-empty" role="status">
      {children}
    </p>
  );
}

function Loading({ children }) {
  return (
    <p className="collab-empty" role="status">
      <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
      {children}
    </p>
  );
}

function ErrorMessage({ children }) {
  return (
    <Alert variant="danger" className="py-2 px-3 mb-0 small">
      {children}
    </Alert>
  );
}

function TripCollaborators({ trip_id }) {
  const dispatch = useDispatch();
  const stored = useSelector((store) => store.collaboratorsReducer);
  const [query, setQuery] = useState('');
  const [confirmingUserId, setConfirmingUserId] = useState(null);

  // Reset whenever the trip changes so the previous trip's members and search
  // results are never shown, then load the new trip's list.
  useEffect(() => {
    setQuery('');
    setConfirmingUserId(null);
    dispatch({ type: COLLABORATORS_RESET, payload: { tripId: trip_id || null } });
    if (trip_id) {
      dispatch({ type: FETCH_COLLABORATORS, payload: { tripId: trip_id } });
    }
  }, [trip_id, dispatch]);

  // Ignore anything in the store that belongs to another trip.
  const state = trip_id && sameTrip(stored.tripId, trip_id) ? stored : initialState;
  const { owner, collaborators, isOwner, listStatus, listError } = state;

  const trimmedQuery = query.trim();
  const queryIsShort = trimmedQuery.length < SEARCH_MIN_LENGTH;

  const handleQueryChange = (e) => {
    const value = e.target.value;
    setQuery(value);
    dispatch({ type: SEARCH_COLLABORATOR_USERS, payload: { tripId: trip_id, query: value } });
  };

  const handleAdd = (userId) => {
    dispatch({ type: ADD_COLLABORATOR, payload: { tripId: trip_id, userId } });
  };

  const handleConfirmRemove = (userId) => {
    setConfirmingUserId(null);
    dispatch({ type: REMOVE_COLLABORATOR, payload: { tripId: trip_id, userId } });
  };

  if (!trip_id || listStatus === 'idle' || (listStatus === 'loading' && !owner)) {
    return (
      <div className="collab-wrapper">
        <Loading>Loading collaborators…</Loading>
      </div>
    );
  }

  if (listStatus === 'error') {
    return (
      <div className="collab-wrapper">
        <ErrorMessage>{listError || 'Could not load collaborators.'}</ErrorMessage>
      </div>
    );
  }

  const removalPending = state.removeStatus === 'loading';
  const renderCollaborator = (c) => {
    const isRemoving = removalPending && state.removingUserId === c.id;

    if (isOwner && confirmingUserId === c.id) {
      return (
        <li key={c.id} className="collab-item" data-testid={`collaborator-${c.id}`}>
          <Avatar username={c.username} />
          <span className="collab-name">Remove {c.username}?</span>
          <button
            type="button"
            className="collab-add-btn"
            aria-label={`Confirm removing ${c.username}`}
            disabled={removalPending}
            onClick={() => handleConfirmRemove(c.id)}
          >
            Confirm
          </button>
          <button
            type="button"
            className="collab-remove"
            aria-label={`Cancel removing ${c.username}`}
            onClick={() => setConfirmingUserId(null)}
          >
            Cancel
          </button>
        </li>
      );
    }

    return (
      <li key={c.id} className="collab-item" data-testid={`collaborator-${c.id}`}>
        <Avatar username={c.username} />
        <span className="collab-name">{c.username}</span>
        <span className="collab-add-label" style={roleLabelStyle}>
          Collaborator
        </span>
        {isOwner && (
          <button
            type="button"
            className="collab-remove"
            aria-label={`Remove ${c.username}`}
            disabled={removalPending}
            onClick={() => setConfirmingUserId(c.id)}
          >
            {isRemoving ? 'Removing…' : '✕'}
          </button>
        )}
      </li>
    );
  };

  const removeSucceeded = isOwner && state.removeStatus === 'success';
  const removeFailed = isOwner && state.removeStatus === 'error';
  const removeErrorMessage = state.removeError || 'Could not remove collaborator.';

  const renderSearchResults = () => {
    if (queryIsShort) {
      return <StatusLine>{SHORT_QUERY_HINT}</StatusLine>;
    }
    if (state.searchStatus === 'loading') {
      return <Loading>Searching…</Loading>;
    }
    if (state.searchStatus === 'error') {
      return <ErrorMessage>{state.searchError || 'Could not search users.'}</ErrorMessage>;
    }
    if (state.searchStatus !== 'success') {
      return null;
    }
    if (state.searchResults.length === 0) {
      return <StatusLine>No matching users</StatusLine>;
    }
    return (
      <ul className="collab-list" aria-label="Matching users">
        {state.searchResults.map((u) => {
          const isAdding = state.addStatus === 'loading' && state.addingUserId === u.id;
          return (
            <li key={u.id} className="collab-item">
              <Avatar username={u.username} />
              <span className="collab-name">{u.username}</span>
              <button
                type="button"
                className="collab-add-btn"
                aria-label={`Add ${u.username}`}
                disabled={state.addStatus === 'loading'}
                onClick={() => handleAdd(u.id)}
              >
                {isAdding ? 'Adding…' : 'Add'}
              </button>
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <div className="collab-wrapper">
      <ul className="collab-list" aria-label="Trip members">
        {owner && (
          <li className="collab-item" data-testid="trip-owner">
            <Avatar username={owner.username} />
            <span className="collab-name">{owner.username}</span>
            <span className="collab-add-label" style={roleLabelStyle}>
              Owner
            </span>
          </li>
        )}
        {collaborators.map(renderCollaborator)}
      </ul>

      {collaborators.length === 0 && <StatusLine>No collaborators yet</StatusLine>}

      {removeSucceeded && <StatusLine>Collaborator removed.</StatusLine>}
      {removeFailed && <ErrorMessage>{removeErrorMessage}</ErrorMessage>}

      {isOwner && (
        <div className="collab-add">
          <div className="collab-add-label">Add Collaborator</div>
          <div className="collab-add-row">
            <Form.Control
              type="search"
              value={query}
              onChange={handleQueryChange}
              maxLength={SEARCH_MAX_LENGTH}
              placeholder="Search by username…"
              aria-label="Search users by username"
              style={searchInputStyle}
            />
          </div>
          <div className="mt-2">{renderSearchResults()}</div>
          {state.addStatus === 'success' && state.addedUser && (
            <StatusLine>Added {state.addedUser.username} as a collaborator.</StatusLine>
          )}
          {state.addStatus === 'error' && (
            <ErrorMessage>{state.addError || 'Could not add collaborator.'}</ErrorMessage>
          )}
        </div>
      )}
    </div>
  );
}

export default TripCollaborators;
