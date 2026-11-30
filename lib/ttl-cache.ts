// A small in-process cache with request de-duplication.
//
// Two things make the dashboard slow without it:
//
//   1. Fan-out. Opening the board fires the inbox, the calendar, the
//      brief and the assistant at once, and each of them used to go to
//      Supabase for the Google token, then to Google, then to iCloud —
//      the same work three or four times in the same second.
//   2. Repeat round-trips that never change between page loads: the
//      iCloud CalDAV discovery handshake, an access token that is still
//      good for another 50 minutes.
//
// `cached` answers both: concurrent callers for the same key share one
// promise, and a settled value is reused until its TTL runs out. Failures
// are never cached — the next caller retries.
//
// In-process only. On serverless hosts a second instance has its own
// copy, which is why every TTL here is short and every write path calls
// `invalidate` for the user it touched.

type Entry<T> = {
  promise: Promise<T>;
  // When the settled value stops being reusable. Infinity while the
  // promise is still pending (in-flight callers always join it).
  expiresAt: number;
};

const store = new Map<string, Entry<unknown>>();

// Bounded so a long-lived instance can't grow without limit.
const MAX_ENTRIES = 2000;

function sweep(now: number) {
  if (store.size < MAX_ENTRIES) return;
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
  // Still full of live entries: drop the oldest inserted.
  while (store.size >= MAX_ENTRIES) {
    const first = store.keys().next().value;
    if (first === undefined) break;
    store.delete(first);
  }
}

/**
 * Run `load` once per `key` per `ttlMs`, sharing the in-flight promise
 * with anyone who asks meanwhile. `ttlMs` may be a function of the
 * value, for things like tokens whose lifetime is only known afterwards.
 */
export function cached<T>(
  key: string,
  ttlMs: number | ((value: T) => number),
  load: () => Promise<T>
): Promise<T> {
  const now = Date.now();
  const hit = store.get(key) as Entry<T> | undefined;
  if (hit && hit.expiresAt > now) return hit.promise;

  sweep(now);

  const entry: Entry<T> = { promise: Promise.resolve() as Promise<T>, expiresAt: Infinity };
  entry.promise = load().then(
    (value) => {
      const ttl = typeof ttlMs === "function" ? ttlMs(value) : ttlMs;
      // Only update if this entry is still the current one — an
      // invalidate() during the load must win.
      if (store.get(key) === entry) {
        if (ttl > 0) entry.expiresAt = Date.now() + ttl;
        else store.delete(key);
      }
      return value;
    },
    (err) => {
      if (store.get(key) === entry) store.delete(key);
      throw err;
    }
  );
  store.set(key, entry as Entry<unknown>);
  return entry.promise;
}

/** Drop every entry whose key starts with `prefix`. */
export function invalidate(prefix: string): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

// Key prefixes, in one place so writers and readers can't drift.
export const cacheKeys = {
  googleClient: (userId: string) => `google-client:${userId}`,
  microsoftClient: (userId: string) => `microsoft-client:${userId}`,
  gmail: (userId: string) => `gmail:${userId}:`,
  outlookMail: (userId: string) => `outlook-mail:${userId}:`,
  calendar: (userId: string) => `calendar:${userId}:`,
  apple: (userId: string) => `apple:${userId}:`,
};

/**
 * Forget everything cached from this user's mail and calendars. Called
 * after anything Nexus changes on their behalf, so the next read shows it.
 */
export function invalidateUserData(userId: string): void {
  invalidate(cacheKeys.gmail(userId));
  invalidate(cacheKeys.outlookMail(userId));
  invalidate(cacheKeys.calendar(userId));
}

/**
 * Map over `items` with at most `limit` promises running at once.
 * Results keep input order; each is a settled result so one failure
 * doesn't sink the rest.
 */
export async function mapSettledLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}
