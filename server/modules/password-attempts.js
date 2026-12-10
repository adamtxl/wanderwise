// In-memory limiter for current-password checks, keyed by user id.
//
// tryAcquire counts the attempt immediately and synchronously, so concurrent
// requests for the same user cannot all pass the check before any of them is
// counted. Callers must call it before their first await.
//
// - tryAcquire(userId): prunes expired entries (synchronously), then refuses with
//   { ok: false, retryAfterSeconds } if the user already has `max` attempts in
//   the current window; otherwise counts the attempt and returns
//   { ok: true, ticket }.
// - recordSuccess(userId, ticket): the password matched, forget the user's
//   attempts.
// - release(userId, ticket): give one slot back. Only for server errors that
//   happen before the password comparison runs.
// - Failed comparisons need no call: the slot is already counted.
//
// The ticket ties recordSuccess and release to the entry that counted the
// attempt. Each new entry gets a new generation, so a late call for an entry
// that has since expired, been cleared by a success or been replaced does
// nothing to the newer entry. A ticket settles once: a second call with it is
// ignored. Calls without a matching ticket change nothing.
//
// The window is fixed and starts at the first counted attempt. The map is
// capped; if it is still full after pruning, new user ids are refused (fail
// closed). State is per process and is lost on restart.

const { performance } = require('node:perf_hooks');

const monotonicNow = () => performance.now();
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10000;

const createPasswordAttemptLimiter = (options = {}) => {
  const max = options.max ?? DEFAULT_MAX_ATTEMPTS;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  let now = options.now ?? monotonicNow;

  // key -> { count, windowStart, generation }
  const entries = new Map();
  let nextGeneration = 1;
  let earliestExpiry = Infinity;

  const keyFor = (userId) => String(userId);

  const isExpired = (entry, time) => time - entry.windowStart >= windowMs;

  // An injected clock can move backwards between insertions.
  const prune = (time) => {
    if (time < earliestExpiry) return;
    earliestExpiry = Infinity;
    for (const [key, entry] of entries) {
      if (isExpired(entry, time)) entries.delete(key);
      else earliestExpiry = Math.min(earliestExpiry, entry.windowStart + windowMs);
    }
  };

  const retryAfterFor = (windowStart, time) =>
    Math.max(1, Math.ceil((windowStart + windowMs - time) / 1000));

  const tryAcquire = (userId) => {
    const time = now();
    prune(time);

    const key = keyFor(userId);
    const entry = entries.get(key);

    if (entry) {
      if (entry.count >= max) {
        return { ok: false, retryAfterSeconds: retryAfterFor(entry.windowStart, time) };
      }
      entry.count += 1;
      return { ok: true, ticket: { key, generation: entry.generation, settled: false } };
    }

    if (entries.size >= maxEntries) {
      return { ok: false, retryAfterSeconds: retryAfterFor(time, time) };
    }

    const generation = nextGeneration;
    nextGeneration += 1;
    earliestExpiry = Math.min(earliestExpiry, time + windowMs);
    entries.set(key, { count: 1, windowStart: time, generation });
    return { ok: true, ticket: { key, generation, settled: false } };
  };

  // Settles the ticket and returns the entry it was issued for, or undefined
  // if the ticket does not belong to this user, was already settled, or its
  // entry is gone or has been replaced by a newer one.
  const settle = (userId, ticket) => {
    const key = keyFor(userId);
    if (!ticket || typeof ticket !== 'object' || ticket.key !== key || ticket.settled) {
      return undefined;
    }
    ticket.settled = true;
    const entry = entries.get(key);
    if (!entry || entry.generation !== ticket.generation) {
      return undefined;
    }
    return entry;
  };

  const recordSuccess = (userId, ticket) => {
    if (settle(userId, ticket)) {
      entries.delete(keyFor(userId));
    }
  };

  const release = (userId, ticket) => {
    const entry = settle(userId, ticket);
    if (!entry) {
      return;
    }
    entry.count -= 1;
    if (entry.count <= 0) {
      entries.delete(keyFor(userId));
    }
  };

  // Test helpers.
  const reset = () => {
    entries.clear();
    earliestExpiry = Infinity;
  };

  const setClock = (clock) => {
    now = clock ?? monotonicNow;
  };

  const size = () => entries.size;

  return { tryAcquire, recordSuccess, release, reset, setClock, size };
};

// Shared instance used by the profile email route.
const passwordAttemptLimiter = createPasswordAttemptLimiter();

module.exports = {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_ENTRIES,
  createPasswordAttemptLimiter,
  passwordAttemptLimiter,
};
