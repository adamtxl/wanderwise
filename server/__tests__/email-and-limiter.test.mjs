import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

const require = createRequire(import.meta.url);
const { charLength, normalizeEmail, isValidEmail } = require('../modules/email.js');
const {
  createPasswordAttemptLimiter,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_ENTRIES,
} = require('../modules/password-attempts.js');

const longAddress = `${'a'.repeat(64)}@${'b'.repeat(186)}.com`; // 255 characters

const INVALID_EMAILS = [
  'a',
  'a@b',
  'a b@c.com',
  'a@@b.com',
  '@b.com',
  'a@.com',
  'a@b.com.',
  longAddress,
];

describe('normalizeEmail', () => {
  it('trims and lowercases', () => {
    expect(normalizeEmail('  New@Example.COM ')).toBe('new@example.com');
    expect(normalizeEmail('\tUser@Mail.Org\n')).toBe('user@mail.org');
  });

  it('turns whitespace-only input into an empty string', () => {
    expect(normalizeEmail('   ')).toBe('');
  });

  it('rejects non-string input', () => {
    for (const value of [null, undefined, 42, {}, [], true]) {
      expect(normalizeEmail(value)).toBeNull();
    }
  });

  it('normalizes the invalid cases without making them valid', () => {
    for (const value of INVALID_EMAILS) {
      expect(isValidEmail(normalizeEmail(value))).toBe(false);
    }
  });
});

describe('isValidEmail', () => {
  it('accepts ordinary addresses', () => {
    expect(isValidEmail('new@example.com')).toBe(true);
    expect(isValidEmail('first.last+tag@sub.example.co.uk')).toBe(true);
    expect(isValidEmail('a@b.co')).toBe(true);
  });

  it('rejects the AC-8 cases', () => {
    expect(longAddress).toHaveLength(255);
    for (const value of INVALID_EMAILS) {
      expect(isValidEmail(value), value.slice(0, 20)).toBe(false);
    }
  });

  it('accepts exactly 254 characters and a 64 character local part', () => {
    const address = `${'a'.repeat(64)}@${'b'.repeat(185)}.com`;
    expect(address).toHaveLength(254);
    expect(isValidEmail(address)).toBe(true);
  });

  it('rejects a local part longer than 64 characters', () => {
    expect(isValidEmail(`${'a'.repeat(65)}@example.com`)).toBe(false);
  });

  // PostgreSQL counts varchar(254) and length() in characters. A character
  // outside the Basic Multilingual Plane is one character but two UTF-16 code
  // units, so String.length would reject valid addresses too early.
  it('counts lengths in characters, not UTF-16 code units', () => {
    const smile = '\u{1F600}';
    expect(smile).toHaveLength(2);
    expect(charLength(smile)).toBe(1);
    expect(charLength('a\u{1F600}b')).toBe(3);
    expect(charLength('é')).toBe(1);
  });

  it('accepts a 64 character local part made of supplementary characters', () => {
    const local = '\u{1F600}'.repeat(64);
    expect(local).toHaveLength(128);
    expect(isValidEmail(`${local}@example.com`)).toBe(true);
    expect(isValidEmail(`${'\u{1F600}'.repeat(65)}@example.com`)).toBe(false);
  });

  it('accepts exactly 254 characters when some are supplementary', () => {
    // 10 supplementary characters in the local part: 254 characters, 264 code units.
    const address = `${'\u{1F600}'.repeat(10)}@${'b'.repeat(239)}.com`;
    expect(charLength(address)).toBe(254);
    expect(address.length).toBe(264);
    expect(isValidEmail(address)).toBe(true);

    const tooLong = `${'\u{1F600}'.repeat(10)}@${'b'.repeat(240)}.com`;
    expect(charLength(tooLong)).toBe(255);
    expect(isValidEmail(tooLong)).toBe(false);
  });

  it('rejects whitespace, empty and non-string input', () => {
    expect(isValidEmail(' a@b.com')).toBe(false);
    expect(isValidEmail('a@b.com\n')).toBe(false);
    expect(isValidEmail('a@b\t.com')).toBe(false);
    expect(isValidEmail('')).toBe(false);
    expect(isValidEmail(null)).toBe(false);
    expect(isValidEmail(undefined)).toBe(false);
    expect(isValidEmail(123)).toBe(false);
  });
});

describe('password attempt limiter', () => {
  let time;
  let limiter;
  let clock;

  beforeEach(() => {
    time = 1_000_000;
    // A Vitest spy stands in for the injected clock.
    clock = vi.fn(() => time);
    limiter = createPasswordAttemptLimiter({ now: clock });
  });

  const acquireN = (n, userId = 1) => Array.from({ length: n }, () => limiter.tryAcquire(userId));

  it('reads the injected clock on every acquisition', () => {
    limiter.tryAcquire(1);
    limiter.tryAcquire(1);
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it('returns a ticket with each grant', () => {
    const grant = limiter.tryAcquire(1);
    expect(grant.ok).toBe(true);
    expect(grant.ticket).toBeTruthy();
  });

  it('uses 5 attempts in a 15 minute window and a 10,000 entry cap by default', () => {
    expect(DEFAULT_MAX_ATTEMPTS).toBe(5);
    expect(DEFAULT_WINDOW_MS).toBe(15 * 60 * 1000);
    expect(DEFAULT_MAX_ENTRIES).toBe(10000);
  });

  it('grants exactly 5 of 10 back-to-back acquisitions for one user', () => {
    const results = [];
    for (let i = 0; i < 10; i += 1) {
      results.push(limiter.tryAcquire(1));
    }
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.slice(0, 5).every((r) => r.ok)).toBe(true);
    expect(results.slice(5).every((r) => r.ok === false)).toBe(true);
    expect(results[5].retryAfterSeconds).toBe(15 * 60);
  });

  it('reports the remaining window in retryAfterSeconds', () => {
    for (let i = 0; i < 5; i += 1) limiter.tryAcquire(1);
    time += 60 * 1000;
    const refused = limiter.tryAcquire(1);
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 14 * 60 });
  });

  it('keeps users independent', () => {
    for (let i = 0; i < 5; i += 1) limiter.tryAcquire('a');
    expect(limiter.tryAcquire('a').ok).toBe(false);
    expect(limiter.tryAcquire('b').ok).toBe(true);
  });

  it('uses a fixed window starting at the first counted attempt', () => {
    expect(limiter.tryAcquire(1).ok).toBe(true);
    time += 10 * 60 * 1000;
    for (let i = 0; i < 4; i += 1) expect(limiter.tryAcquire(1).ok).toBe(true);
    expect(limiter.tryAcquire(1).ok).toBe(false);

    // 15 minutes after the first attempt the window ends, even though the
    // later attempts were only 5 minutes ago.
    time += 5 * 60 * 1000;
    expect(limiter.tryAcquire(1).ok).toBe(true);
  });

  it('allows attempts again once the window has passed', () => {
    for (let i = 0; i < 5; i += 1) limiter.tryAcquire(1);
    time += DEFAULT_WINDOW_MS - 1;
    expect(limiter.tryAcquire(1).ok).toBe(false);
    time += 1;
    expect(limiter.tryAcquire(1).ok).toBe(true);
  });

  it('recordSuccess clears the count', () => {
    const grants = acquireN(4);
    limiter.recordSuccess(1, grants[3].ticket);
    for (let i = 0; i < 5; i += 1) expect(limiter.tryAcquire(1).ok).toBe(true);
    expect(limiter.tryAcquire(1).ok).toBe(false);
  });

  it('release gives back one slot', () => {
    const grants = acquireN(5);
    limiter.release(1, grants[2].ticket);
    expect(limiter.tryAcquire(1).ok).toBe(true);
    expect(limiter.tryAcquire(1).ok).toBe(false);
  });

  it('release of the only slot removes the entry', () => {
    const { ticket } = limiter.tryAcquire(1);
    expect(limiter.size()).toBe(1);
    limiter.release(1, ticket);
    expect(limiter.size()).toBe(0);
    limiter.release(1, ticket);
    expect(limiter.size()).toBe(0);
  });

  it('treats numeric and string ids as the same user', () => {
    for (let i = 0; i < 5; i += 1) limiter.tryAcquire(7);
    expect(limiter.tryAcquire('7').ok).toBe(false);
  });

  it('reset clears every user', () => {
    for (let i = 0; i < 5; i += 1) limiter.tryAcquire(1);
    limiter.reset();
    expect(limiter.tryAcquire(1).ok).toBe(true);
  });

  it('accepts a configurable max and window', () => {
    const small = createPasswordAttemptLimiter({ max: 2, windowMs: 1000, now: clock });
    expect(small.tryAcquire(1).ok).toBe(true);
    expect(small.tryAcquire(1).ok).toBe(true);
    expect(small.tryAcquire(1)).toEqual({ ok: false, retryAfterSeconds: 1 });
    time += 1000;
    expect(small.tryAcquire(1).ok).toBe(true);
  });

  it('lets tests replace the clock with setClock', () => {
    const shared = createPasswordAttemptLimiter();
    let fake = 0;
    shared.setClock(() => fake);
    for (let i = 0; i < 5; i += 1) shared.tryAcquire(1);
    expect(shared.tryAcquire(1).ok).toBe(false);
    fake += DEFAULT_WINDOW_MS;
    expect(shared.tryAcquire(1).ok).toBe(true);
  });

  it('fails closed for new users when the map is full after pruning', () => {
    const capped = createPasswordAttemptLimiter({ maxEntries: 3, now: clock });
    expect(capped.tryAcquire(1).ok).toBe(true);
    expect(capped.tryAcquire(2).ok).toBe(true);
    expect(capped.tryAcquire(3).ok).toBe(true);

    const refused = capped.tryAcquire(4);
    expect(refused.ok).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(capped.size()).toBe(3);

    // Users already tracked keep their remaining attempts.
    expect(capped.tryAcquire(1).ok).toBe(true);

    // Once the entries expire, pruning makes room again.
    time += DEFAULT_WINDOW_MS;
    expect(capped.tryAcquire(4).ok).toBe(true);
    expect(capped.size()).toBe(1);
  });

  it('caps the default map at 10,000 entries', () => {
    for (let id = 1; id <= DEFAULT_MAX_ENTRIES; id += 1) {
      expect(limiter.tryAcquire(id).ok).toBe(true);
    }
    expect(limiter.size()).toBe(DEFAULT_MAX_ENTRIES);
    expect(limiter.tryAcquire(DEFAULT_MAX_ENTRIES + 1).ok).toBe(false);
    expect(limiter.size()).toBe(DEFAULT_MAX_ENTRIES);
  });

  it('frees room when a user succeeds', () => {
    const capped = createPasswordAttemptLimiter({ maxEntries: 1, now: clock });
    const { ticket } = capped.tryAcquire(1);
    expect(capped.tryAcquire(2).ok).toBe(false);
    capped.recordSuccess(1, ticket);
    expect(capped.tryAcquire(2).ok).toBe(true);
  });

  describe('tickets tie release and recordSuccess to their own entry', () => {
    it('ignores a delayed release after the window expired and a new entry started', () => {
      const stale = limiter.tryAcquire(1);
      time += DEFAULT_WINDOW_MS;
      const fresh = acquireN(5);
      expect(fresh.every((r) => r.ok)).toBe(true);
      expect(limiter.tryAcquire(1).ok).toBe(false);

      // The hash read of the first attempt fails only now.
      limiter.release(1, stale.ticket);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });

    it('ignores a delayed release after a success cleared the entry and new attempts began', () => {
      const delayed = limiter.tryAcquire(1);
      const succeeded = limiter.tryAcquire(1);
      limiter.recordSuccess(1, succeeded.ticket);
      expect(limiter.size()).toBe(0);

      expect(acquireN(5).every((r) => r.ok)).toBe(true);
      limiter.release(1, delayed.ticket);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });

    it('ignores a delayed success after the window expired and a new entry started', () => {
      const stale = limiter.tryAcquire(1);
      time += DEFAULT_WINDOW_MS;
      expect(acquireN(5).every((r) => r.ok)).toBe(true);

      limiter.recordSuccess(1, stale.ticket);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });

    it('ignores a delayed success after another success and new failures', () => {
      const first = limiter.tryAcquire(1);
      const second = limiter.tryAcquire(1);
      limiter.recordSuccess(1, second.ticket);
      expect(acquireN(5).every((r) => r.ok)).toBe(true);

      limiter.recordSuccess(1, first.ticket);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });

    it('still releases concurrent in-flight attempts of the same entry, once each', () => {
      const grants = acquireN(5);
      expect(limiter.tryAcquire(1).ok).toBe(false);

      // Two of the five in-flight hash reads fail.
      limiter.release(1, grants[1].ticket);
      limiter.release(1, grants[3].ticket);
      // Releasing the same ticket again gives nothing more back.
      limiter.release(1, grants[1].ticket);

      expect(limiter.tryAcquire(1).ok).toBe(true);
      expect(limiter.tryAcquire(1).ok).toBe(true);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });

    it('lets a success of one in-flight attempt clear the shared entry', () => {
      const grants = acquireN(3);
      limiter.recordSuccess(1, grants[0].ticket);
      expect(limiter.size()).toBe(0);
      // The other in-flight attempts finishing later change nothing.
      limiter.release(1, grants[1].ticket);
      limiter.recordSuccess(1, grants[2].ticket);
      expect(acquireN(5).every((r) => r.ok)).toBe(true);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });

    it("ignores calls without a ticket or with another user's ticket", () => {
      const other = limiter.tryAcquire(2);
      acquireN(5);
      limiter.release(1);
      limiter.recordSuccess(1);
      limiter.release(1, other.ticket);
      limiter.recordSuccess(1, other.ticket);
      expect(limiter.tryAcquire(1).ok).toBe(false);
    });
  });
});

it('prunes an expired entry inserted behind a live one after the clock moves backward', () => {
  let now = 500;
  const limiter = createPasswordAttemptLimiter({ maxEntries: 2, windowMs: 100, now: () => now });
  limiter.tryAcquire('first');
  now = 400;
  limiter.tryAcquire('second');
  now = 510;
  expect(limiter.tryAcquire('third').ok).toBe(true);
  expect(limiter.size()).toBe(2);
});

it('uses elapsed time for the production window even when the wall clock jumps', () => {
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(100);
  const wall = vi.spyOn(Date, 'now').mockReturnValue(100);
  try {
    const limiter = createPasswordAttemptLimiter({ max: 1 });
    expect(limiter.tryAcquire(1).ok).toBe(true);
    wall.mockReturnValue(10 * DEFAULT_WINDOW_MS);
    elapsed.mockReturnValue(100 + DEFAULT_WINDOW_MS - 1000);
    expect(limiter.tryAcquire(1)).toEqual({ ok: false, retryAfterSeconds: 1 });
    wall.mockReturnValue(-10 * DEFAULT_WINDOW_MS);
    elapsed.mockReturnValue(100 + DEFAULT_WINDOW_MS);
    expect(limiter.tryAcquire(1).ok).toBe(true);
  } finally {
    elapsed.mockRestore();
    wall.mockRestore();
  }
});
