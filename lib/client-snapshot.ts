// The last good data each dashboard panel showed, kept for the life of
// the browser tab.
//
// Switching between Home, Email and Calendar unmounts one panel and
// mounts the next, and every panel used to start over from a spinner:
// going Home → Email → Home re-asked for the brief and the calendar and
// showed nothing until they came back. Now a panel mirrors what it is
// showing into here, starts from it when it mounts again, and refreshes
// behind it the way it always did. The spinner is only ever seen once.
//
// Browser-only and in memory: nothing is written to the server's module
// scope (which every user shares) or to storage. It is wiped whenever
// the signed-in user changes, so one account's mail can never be painted
// for another.

const store = new Map<string, unknown>();
let owner: string | null | undefined;

const inBrowser = () => typeof window !== "undefined";

/** Call with the signed-in user's id before any panel reads. */
export function claimSnapshots(userId: string | null | undefined): void {
  if (!inBrowser() || userId === undefined) return;
  if (owner !== undefined && owner !== userId) store.clear();
  owner = userId;
}

export function readSnapshot<T>(key: string): T | undefined {
  if (!inBrowser() || !owner) return undefined;
  return store.get(key) as T | undefined;
}

export function writeSnapshot<T>(key: string, value: T): void {
  if (!inBrowser() || !owner) return;
  store.set(key, value);
}

export function dropSnapshot(key: string): void {
  store.delete(key);
}
