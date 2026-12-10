// Build a console-only copy. A repeated reference (including a cycle) never
// points the logger back into the original action or state.
export const REDACTED = '[redacted]';

const isSensitiveKey = (key) => /password|^email$|^hash$|^config$|^request$/i.test(key);

export const redactForLog = (value, seen = new WeakSet()) => {
  if (typeof value === 'function') return REDACTED;
  if (value === null || typeof value !== 'object') {
    // Usernames and free text can also contain an address or a bcrypt hash.
    if (typeof value === 'string' && (value.includes('@') || /\$2[aby]\$/.test(value))) {
      return REDACTED;
    }
    return value;
  }
  if (seen.has(value)) return REDACTED;
  seen.add(value);

  if (Array.isArray(value)) return value.map((item) => redactForLog(item, seen));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return REDACTED;

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveKey(key) && item != null ? REDACTED : redactForLog(item, seen),
    ])
  );
};

export const LOG_REDACTION_OPTIONS = {
  actionTransformer: redactForLog,
  stateTransformer: redactForLog,
  logErrors: false,
};
