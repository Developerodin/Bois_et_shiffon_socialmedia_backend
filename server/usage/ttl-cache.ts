/**
 * Answers kept in this process for a short while, for the admin console's costly figures. The promise is kept, so
 * readers who miss at once share one computation, and a failed one is forgotten. Callers check who is asking and what
 * they ask for before they get here: a key never holds anything a person typed unchecked.
 * ponytail: per process, so two API instances can differ by up to one TTL. server/db/read-cache.ts is the shared one,
 * kept in Postgres; Health can't rest on the database it checks.
 */
const MAX_KEYS = 50;
const store = new Map<string, { until: number; value: Promise<unknown> }>();

/** `ttlMs`: how long to keep the answer, or a function of the answer (counted from when it arrives). */
export function ttlCached<T>(key: string, ttlMs: number | ((value: T) => number), load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.until > now) return hit.value as Promise<T>;
  for (const [k, e] of store) if (e.until <= now) store.delete(k);
  while (store.size >= MAX_KEYS) store.delete(store.keys().next().value!); // a Map lists its oldest entry first
  const value = load();
  const entry = { until: typeof ttlMs === "number" ? now + ttlMs : Infinity, value };
  store.set(key, entry);
  value.then(
    (v) => {
      if (typeof ttlMs === "function") entry.until = Date.now() + ttlMs(v);
    },
    () => {
      if (store.get(key) === entry) store.delete(key);
    },
  );
  return value;
}

/** Tests: start empty. */
export const clearTtlCache = () => store.clear();
