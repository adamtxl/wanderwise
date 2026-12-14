// In-memory sliding-window limiter keyed by client address, plus the one
// clientKey(req) function every IP limit uses.
//
// Same conventions as createPasswordAttemptLimiter (password-attempts.js):
// tryAcquire is synchronous and counts the attempt immediately, so callers
// call it before their first await and simultaneous requests are all counted.
//
// - tryAcquire(key): drops this key's attempts older than the window, then
//   refuses with { ok: false, retryAfterSeconds } if `max` attempts remain in
//   the window; otherwise records the attempt and returns { ok: true }.
// - Sliding window: each attempt expires windowMs after it was made.
// - Bounded: at most maxEntries keys. Keys are kept in least-recently-used
//   order. When a new key arrives and the map is full, the least recently
//   used (oldest) key is evicted (D-4), so the limiter never refuses a
//   client only because the map is full. Eviction can forget a busy client's
//   count, which is why these limits are secondary: the per-account limits
//   in the database are the primary control.
// - State is per process and is lost on restart.
//
// Client-IP trust: clientKey reads only req.ip. X-Forwarded-For is never read
// here. Express derives req.ip from the socket address, or, when the app sets
// `trust proxy` (production: 1 hop, see server/app.js), from the rightmost
// X-Forwarded-For entry added by that proxy.

const net = require('node:net');
const { performance } = require('node:perf_hooks');

const monotonicNow = () => performance.now();
const DEFAULT_MAX_ENTRIES = 10000;

const createIpRateLimiter = (options = {}) => {
  const max = options.max;
  const windowMs = options.windowMs;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  if (!Number.isInteger(max) || max < 1) throw new TypeError('max must be a positive integer');
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new TypeError('windowMs must be a positive number');
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError('maxEntries must be a positive integer');
  }
  let now = options.now ?? monotonicNow;

  // key -> ascending attempt times. Map order is least recently used first.
  const entries = new Map();

  const dropExpired = (stamps, time) => {
    while (stamps.length > 0 && time - stamps[0] >= windowMs) stamps.shift();
  };

  // Opportunistic cleanup: forget up to two least recently used keys whose
  // attempts have all expired. Keeps the map small without a timer.
  const pruneFront = (time) => {
    for (let i = 0; i < 2; i += 1) {
      const first = entries.entries().next();
      if (first.done) return;
      const [key, stamps] = first.value;
      dropExpired(stamps, time);
      if (stamps.length > 0) return;
      entries.delete(key);
    }
  };

  const tryAcquire = (rawKey) => {
    const time = now();
    const key = String(rawKey);
    pruneFront(time);

    let stamps = entries.get(key);
    if (stamps) {
      dropExpired(stamps, time);
      // Re-inserted below, which marks the key as most recently used.
      entries.delete(key);
    } else {
      stamps = [];
    }

    if (stamps.length >= max) {
      entries.set(key, stamps);
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil((stamps[0] + windowMs - time) / 1000)),
      };
    }

    if (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
    }
    stamps.push(time);
    entries.set(key, stamps);
    return { ok: true };
  };

  // Test helpers.
  const reset = () => entries.clear();
  const setClock = (clock) => {
    now = clock ?? monotonicNow;
  };
  const size = () => entries.size;
  const has = (key) => entries.has(String(key));

  return { tryAcquire, reset, setClock, size, has };
};

/**
 * Expands an IPv6 address to its eight 16-bit groups, or returns null.
 * @param {string} address
 * @returns {number[] | null}
 */
const ipv6Groups = (address) => {
  let value = address;
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!net.isIPv6(value)) return null;

  // An embedded dotted IPv4 tail becomes two groups.
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (net.isIPv4(tail)) {
    const [a, b, c, d] = tail.split('.').map(Number);
    const high = ((a << 8) | b).toString(16);
    const low = ((c << 8) | d).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const [head, rest] = value.split('::');
  const parse = (part) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
  const left = parse(head);
  if (rest === undefined) return left.length === 8 ? left : null;
  const right = parse(rest);
  const fill = 8 - left.length - right.length;
  if (fill < 0) return null;
  return [...left, ...new Array(fill).fill(0), ...right];
};

/**
 * The limiter key for a request. Reads only req.ip. IPv4 addresses (and
 * IPv4-mapped IPv6 addresses) are keyed by the full address; other IPv6
 * addresses by their /64 prefix, since one client usually controls a whole
 * /64.
 * @param {{ ip?: unknown }} req
 * @returns {string}
 */
const clientKey = (req) => {
  const ip = req && typeof req.ip === 'string' ? req.ip : '';
  if (net.isIPv4(ip)) return `ip4:${ip}`;
  const groups = ipv6Groups(ip);
  if (groups) {
    const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
    if (mapped) {
      const [hi, lo] = [groups[6], groups[7]];
      return `ip4:${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    }
    return `ip6:${groups
      .slice(0, 4)
      .map((group) => group.toString(16))
      .join(':')}::/64`;
  }
  return 'ip:unknown';
};

module.exports = { DEFAULT_MAX_ENTRIES, createIpRateLimiter, clientKey };
