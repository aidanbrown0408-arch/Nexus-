// A deliberately small Microsoft Graph client.
//
// Not @microsoft/microsoft-graph-client: Nexus calls perhaps eight Graph
// endpoints, all plain JSON over HTTPS, and the SDK would add a
// dependency tree to keep patched for what is a fetch with a bearer
// token. Keeping it to `fetch` also means tests mock exactly one thing
// (globalThis.fetch) and never touch the network.
//
// Two rules this file exists to enforce:
//
//   - The access token only ever goes to graph.microsoft.com. Paging
//     follows `@odata.nextLink`, which is a URL the response hands us;
//     one that pointed anywhere else would otherwise get the user's
//     token attached to it.
//   - Errors carry Graph's status and code, never the token or the
//     request headers, so they're safe to log.

export const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

// Graph returns every dateTime in UTC unless asked otherwise. Asking
// explicitly means a change of default on Microsoft's side can't
// silently shift every event.
export const PREFER_UTC = 'outlook.timezone="UTC"';

// Mail ids that survive a folder move. By default Graph gives a message a
// new id when it changes folder — and archiving, moving to Deleted Items
// and restoring are all folder moves, so an undo holding the old id would
// find nothing. Every mail call sends this.
export const PREFER_IMMUTABLE_IDS = 'IdType="ImmutableId"';
// Message bodies as plain text, converted by Outlook, so the same
// quoted-reply handling that works on Gmail's text/plain works here.
export const PREFER_TEXT_BODY = 'outlook.body-content-type="text"';

/** One Prefer header carrying several preferences, as Graph expects. */
export function prefer(...values: string[]): Record<string, string> {
  return { Prefer: values.join(", ") };
}

const REQUEST_TIMEOUT_MS = 15_000;
// Throttling. Graph answers 429 (and sometimes 503/504) with a
// Retry-After. Up to three attempts, honouring Retry-After when it's
// short; without one, exponential backoff with jitter. A longer wait than
// this is reported as `throttled` rather than slept through — a request
// held for a minute is worse than "Outlook unavailable" for now, and the
// rest of the page (Gmail, the calendar) isn't held up by it.
const MAX_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 10_000;
const BACKOFF_BASE_MS = 500;

export class GraphError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.name = "GraphError";
    this.status = status;
    this.code = code;
  }
}

export type GraphAuth = { accessToken: string };

type RequestOptions = {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
};

function buildUrl(path: string, query?: RequestOptions["query"]): string {
  const url = path.startsWith("https://")
    ? new URL(path)
    : new URL(`${GRAPH_BASE}${path.startsWith("/") ? "" : "/"}${path}`);
  if (url.origin !== "https://graph.microsoft.com") {
    throw new GraphError(0, "untrusted_url", "Refusing to send a Graph token outside graph.microsoft.com");
  }
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  return url.toString();
}

async function readError(response: Response): Promise<GraphError> {
  let code: string | null = null;
  let message = `Graph request failed (${response.status})`;
  try {
    const data = (await response.json()) as {
      error?: { code?: string; message?: string };
    };
    code = data?.error?.code ?? null;
    if (data?.error?.message) message = data.error.message;
  } catch {
    // Not JSON — keep the generic message.
  }
  return new GraphError(response.status, code, message);
}

/**
 * How long to wait before attempt `attempt + 1`, or null to give up.
 * Exported for tests.
 */
export function retryDelayMs(
  attempt: number,
  retryAfterHeader: string | null,
  random: () => number = Math.random
): number | null {
  if (attempt + 1 >= MAX_ATTEMPTS) return null;
  if (retryAfterHeader !== null && retryAfterHeader.trim() !== "") {
    const seconds = Number(retryAfterHeader);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    const ms = seconds * 1000;
    return ms <= MAX_RETRY_AFTER_MS ? Math.max(ms, 250) : null;
  }
  const base = BACKOFF_BASE_MS * 2 ** attempt;
  return Math.round(base + random() * base);
}

/**
 * One Graph call. Returns parsed JSON, or null for a 202/204. Retries
 * 429/503/504 with backoff (see retryDelayMs); gives up with a
 * `throttled` GraphError rather than waiting a long time.
 */
export async function graphRequest<T>(
  auth: GraphAuth,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  options: RequestOptions = {}
): Promise<T | null> {
  const url = buildUrl(path, options.query);

  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        Accept: "application/json",
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(options.headers ?? {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.ok) {
      if (response.status === 202 || response.status === 204) return null;
      const text = await response.text();
      return text ? (JSON.parse(text) as T) : null;
    }

    const retryable = [429, 503, 504].includes(response.status);
    if (retryable) {
      const delay = retryDelayMs(attempt, response.headers.get("retry-after"));
      if (delay !== null) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (response.status === 429) {
        throw new GraphError(429, "throttled", "Microsoft is rate-limiting requests right now");
      }
    }
    throw await readError(response);
  }
}

/**
 * Follow `@odata.nextLink` until `max` items or the end. Returns
 * whatever was collected plus whether more were left on the server.
 */
export async function graphPaged<T>(
  auth: GraphAuth,
  path: string,
  options: RequestOptions,
  max: number
): Promise<{ items: T[]; more: boolean }> {
  const items: T[] = [];
  let next: string | null = buildUrl(path, options.query);
  while (next && items.length < max) {
    const page: { value?: T[]; "@odata.nextLink"?: string } | null =
      await graphRequest<{ value?: T[]; "@odata.nextLink"?: string }>(
        auth,
        "GET",
        next,
        { headers: options.headers }
      );
    items.push(...(page?.value ?? []));
    next = page?.["@odata.nextLink"] ?? null;
  }
  return { items: items.slice(0, max), more: Boolean(next) || items.length > max };
}

/** Graph's status code from any thrown value, when there is one. */
export function graphStatus(err: unknown): number | null {
  return err instanceof GraphError ? err.status : null;
}

// --- $batch ---------------------------------------------------------------

export type BatchRequest = {
  id: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  // Relative to /v1.0, e.g. "/me/messages/{id}/move".
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
};

export type BatchResponse = { id: string; status: number; body: unknown };

// Graph accepts at most 20 requests per $batch.
const BATCH_SIZE = 20;

/**
 * Run many small requests as $batch calls of 20, one batch at a time
 * (never in parallel, which is what trips throttling). Each result is
 * reported on its own: one message that couldn't move doesn't hide that
 * nineteen did.
 */
export async function graphBatch(
  auth: GraphAuth,
  requests: BatchRequest[]
): Promise<BatchResponse[]> {
  const results: BatchResponse[] = [];
  for (let i = 0; i < requests.length; i += BATCH_SIZE) {
    const chunk = requests.slice(i, i + BATCH_SIZE).map((r) => ({
      id: r.id,
      method: r.method,
      url: r.url,
      ...(r.body !== undefined
        ? { body: r.body, headers: { "Content-Type": "application/json", ...(r.headers ?? {}) } }
        : r.headers
          ? { headers: r.headers }
          : {}),
    }));
    const response = await graphRequest<{ responses?: BatchResponse[] }>(auth, "POST", "/$batch", {
      body: { requests: chunk },
    });
    results.push(...(response?.responses ?? []));
  }
  return results;
}
