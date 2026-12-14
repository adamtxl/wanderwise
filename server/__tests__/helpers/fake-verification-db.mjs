/* global Buffer */
// eslint.config.mjs gives .mjs files no Node globals, so they are declared here.
//
// In-memory stand-in for the database used by the email verification tests.
// It understands exactly the statements exported as SQL by
// server/modules/email-verification.js and throws on anything else, so an
// unexpected query fails the test instead of silently passing. Transactions
// are modelled with a snapshot taken at BEGIN and restored on ROLLBACK.
// There is no real concurrency: lock behaviour is covered by the real
// PostgreSQL suite (email-verification.pg.test.mjs).
//
// Time is kept in integer microseconds, like PostgreSQL's timestamptz. The
// clock statement returns the same exact UTC text PostgreSQL returns, and
// every statement that takes t accepts only that text, so a regression that
// round-trips t through a JavaScript Date (milliseconds) fails here. Row
// fields stay Date objects for the tests; the exact value is in *_us.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SQL } = require('../../modules/email-verification.js');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const US = 1000; // microseconds per millisecond
const HOUR_US = HOUR * US;
const MINUTE_US = MINUTE * US;

const CLOCK_TEXT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})(\d{3})Z$/;

// Milliseconds (may be fractional) to integer microseconds.
export const toMicros = (ms) => Math.round(ms * US);

// The text to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') produces.
export const clockText = (us) => {
  const ms = Math.floor(us / US);
  const extra = String(us - ms * US).padStart(3, '0');
  return `${new Date(ms).toISOString().slice(0, -1)}${extra}Z`;
};

const parseClockText = (value) => {
  if (typeof value !== 'string') {
    throw new Error('fake database: t must be the exact clock text, not a Date');
  }
  const match = CLOCK_TEXT.exec(value);
  if (!match) throw new Error('fake database: t is not canonical clock text');
  return Date.parse(`${match[1]}.${match[2]}Z`) * US + Number(match[3]);
};

const microsOf = (row, field) =>
  Number.isInteger(row[`${field}_us`]) ? row[`${field}_us`] : row[field].getTime() * US;
const dateOf = (us) => new Date(Math.floor(us / US));

const keyBySql = new Map(Object.entries(SQL).map(([key, text]) => [text, key]));

export const FAKE_EPOCH = Date.parse('2026-12-10T12:00:00.000Z');

export function createFakeDb({ now = FAKE_EPOCH } = {}) {
  let clockUs = toMicros(now);
  const state = { users: new Map(), tokens: new Map(), requests: [], nextRequestId: 1 };
  const log = [];
  const failures = new Map();
  const holds = new Map();
  const overrides = new Map();
  const counters = { connects: 0, checkedOut: 0, openTransactions: 0, releasedInTransaction: 0 };
  let nextClientId = 1;

  const snapshot = () => ({
    users: new Map([...state.users].map(([id, user]) => [id, { ...user }])),
    tokens: new Map(
      [...state.tokens].map(([id, token]) => [
        id,
        { ...token, token_hash: Buffer.from(token.token_hash) },
      ])
    ),
    requests: state.requests.map((request) => ({ ...request })),
    nextRequestId: state.nextRequestId,
  });

  const restore = (saved) => {
    state.users = saved.users;
    state.tokens = saved.tokens;
    state.requests = saved.requests;
    state.nextRequestId = saved.nextRequestId;
  };

  const result = (rows = [], rowCount = rows.length) => ({ rows, rowCount });

  const run = (key, params, ctx) => {
    switch (key) {
      case 'begin':
        ctx.saved = snapshot();
        ctx.inTransaction = true;
        counters.openTransactions += 1;
        return result();
      case 'commit':
      case 'rollback':
        if (ctx.inTransaction) {
          if (key === 'rollback') restore(ctx.saved);
          ctx.saved = null;
          ctx.inTransaction = false;
          counters.openTransactions -= 1;
        }
        return result();
      case 'lockTimeout':
      case 'sweepStatementTimeout':
      case 'sweepLockTimeout':
        return result();
      case 'lockUserForIssue': {
        const user = state.users.get(params[0]);
        return result(
          user ? [{ email: user.email, email_verified_at: user.email_verified_at }] : []
        );
      }
      case 'clock':
        return result([{ t: clockText(clockUs) }]);
      case 'deleteOldRequests': {
        const cutoff = parseClockText(params[1]) - HOUR_US;
        const before = state.requests.length;
        state.requests = state.requests.filter(
          (r) => !(r.user_id === params[0] && microsOf(r, 'requested_at') <= cutoff)
        );
        return result([], before - state.requests.length);
      }
      case 'countRequests': {
        // Mirrors the SQL: exact microsecond comparisons, and
        // ceil(extract(epoch FROM interval)) for the waits.
        const t = parseClockText(params[1]);
        const inWindow = state.requests
          .filter((r) => {
            const at = microsOf(r, 'requested_at');
            return r.user_id === params[0] && at > t - HOUR_US && at <= t;
          })
          .map((r) => microsOf(r, 'requested_at'));
        if (inWindow.length === 0) {
          return result([
            { count: 0, cooling_down: false, cooldown_seconds: null, window_seconds: null },
          ]);
        }
        const newest = Math.max(...inWindow);
        const oldest = Math.min(...inWindow);
        const ceilSeconds = (us) => Math.ceil(us / 1_000_000);
        return result([
          {
            count: inWindow.length,
            cooling_down: newest > t - MINUTE_US,
            cooldown_seconds: ceilSeconds(newest + MINUTE_US - t),
            window_seconds: ceilSeconds(oldest + HOUR_US - t),
          },
        ]);
      }
      case 'insertRequest': {
        const t = parseClockText(params[1]);
        state.requests.push({
          id: state.nextRequestId++,
          user_id: params[0],
          requested_at: dateOf(t),
          requested_at_us: t,
        });
        return result([], 1);
      }
      case 'upsertToken': {
        const t = parseClockText(params[3]);
        state.tokens.set(params[0], {
          user_id: params[0],
          token_hash: Buffer.from(params[1]),
          email: params[2],
          created_at: dateOf(t),
          expires_at: dateOf(t + 30 * MINUTE_US),
          created_at_us: t,
          expires_at_us: t + 30 * MINUTE_US,
        });
        return result([], 1);
      }
      case 'lockUserForCompensation':
        return result(state.users.has(params[0]) ? [{ '?column?': 1 }] : []);
      case 'deleteIssuedToken': {
        const token = state.tokens.get(params[0]);
        if (token && token.token_hash.equals(params[1])) {
          state.tokens.delete(params[0]);
          return result([], 1);
        }
        return result([], 0);
      }
      case 'findToken': {
        const match = [...state.tokens.values()].find((t) => t.token_hash.equals(params[0]));
        return result(match ? [{ user_id: match.user_id }] : []);
      }
      case 'lockUserForRedeem': {
        const user = state.users.get(params[0]);
        return result(user ? [{ email: user.email }] : []);
      }
      case 'consumeToken': {
        const token = state.tokens.get(params[0]);
        if (!token || !token.token_hash.equals(params[1])) return result();
        state.tokens.delete(params[0]);
        return result([{ email: token.email, live: clockUs < microsOf(token, 'expires_at') }]);
      }
      case 'markVerified': {
        const user = state.users.get(params[0]);
        if (!user || user.email !== params[1]) return result([], 0);
        if (user.email_verified_at === null) user.email_verified_at = dateOf(clockUs);
        return result([], 1);
      }
      case 'sweepRequests': {
        const cutoff = clockUs - 2 * HOUR_US;
        const doomed = state.requests
          .filter((r) => microsOf(r, 'requested_at') < cutoff)
          .sort((a, b) => a.requested_at - b.requested_at)
          .slice(0, 100)
          .map((r) => r.id);
        state.requests = state.requests.filter((r) => !doomed.includes(r.id));
        return result([], doomed.length);
      }
      case 'sweepTokens': {
        const doomed = [...state.tokens.values()]
          .filter((t) => microsOf(t, 'expires_at') <= clockUs)
          .sort((a, b) => a.expires_at - b.expires_at)
          .slice(0, 100);
        for (const t of doomed) state.tokens.delete(t.user_id);
        return result([], doomed.length);
      }
      default:
        throw new Error(`fake database: unhandled statement ${key}`);
    }
  };

  const execute = async (text, params = [], ctx) => {
    const key = keyBySql.get(text) ?? null;
    log.push({ key, text, params, via: ctx.id });
    if (key === null) throw new Error('fake database: unknown statement');
    const hold = holds.get(key);
    if (hold) {
      holds.delete(key);
      await hold.promise;
    }
    const failure = failures.get(key);
    if (failure && failure.remaining > 0) {
      failure.remaining -= 1;
      throw failure.error;
    }
    const override = overrides.get(key);
    if (override) {
      overrides.delete(key);
      return override;
    }
    return run(key, params, ctx);
  };

  const poolContext = { id: 'pool', inTransaction: false, saved: null };

  const pool = {
    query: (text, params) => execute(text, params, poolContext),
    connect: async () => {
      counters.connects += 1;
      counters.checkedOut += 1;
      const ctx = { id: `client-${nextClientId++}`, inTransaction: false, saved: null };
      let released = false;
      return {
        query: (text, params) => execute(text, params, ctx),
        release: () => {
          if (released) throw new Error('fake database: client released twice');
          released = true;
          counters.checkedOut -= 1;
          if (ctx.inTransaction) {
            counters.releasedInTransaction += 1;
            counters.openTransactions -= 1;
            ctx.inTransaction = false;
          }
        },
      };
    },
  };

  return {
    pool,
    state,
    log,
    counters,
    keys: () => log.map((entry) => entry.key),
    // Milliseconds; fractional values set sub-millisecond times.
    now: () => clockUs / US,
    nowMicros: () => clockUs,
    setNow: (ms) => {
      clockUs = toMicros(ms);
    },
    advance: (ms) => {
      clockUs += toMicros(ms);
    },
    // Exact integer microseconds, for sub-millisecond boundaries (a
    // fractional millisecond near 1.8e12 cannot carry six digits).
    setNowMicros: (us) => {
      if (!Number.isSafeInteger(us)) throw new Error('fake database: integer microseconds');
      clockUs = us;
    },
    addUser: (id, { email = null, email_verified_at = null } = {}) => {
      state.users.set(id, { id, email, email_verified_at });
    },
    // UPDATE "user" SET email = ...: the 004 trigger clears email_verified_at
    // and the 005 trigger deletes the outstanding token.
    changeEmail: (id, email) => {
      const user = state.users.get(id);
      if (user.email !== email) {
        user.email = email;
        user.email_verified_at = null;
        state.tokens.delete(id);
      }
    },
    deleteUser: (id) => {
      state.users.delete(id);
      state.tokens.delete(id);
      state.requests = state.requests.filter((r) => r.user_id !== id);
    },
    // requestedAtMs may be fractional (sub-millisecond).
    addRequest: (userId, requestedAtMs) => {
      const us = toMicros(requestedAtMs);
      state.requests.push({
        id: state.nextRequestId++,
        user_id: userId,
        requested_at: dateOf(us),
        requested_at_us: us,
      });
    },
    addRequestMicros: (userId, us) => {
      if (!Number.isSafeInteger(us)) throw new Error('fake database: integer microseconds');
      state.requests.push({
        id: state.nextRequestId++,
        user_id: userId,
        requested_at: dateOf(us),
        requested_at_us: us,
      });
    },
    failOn: (key, error, times = 1) => {
      failures.set(key, { error, remaining: times });
    },
    // The next execution of `key` returns `value` without touching state.
    respondNext: (key, value) => {
      overrides.set(key, value);
    },
    // The next execution of `key` waits until the returned controller
    // settles it.
    holdNext: (key) => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Observed here too, so settling before the statement runs never
      // produces an unhandled rejection.
      promise.catch(() => {});
      holds.set(key, { promise });
      return { resolve: () => resolve(), reject: (err) => reject(err) };
    },
  };
}
