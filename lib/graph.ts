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

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_MS = 5_000;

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
 * One Graph call. Returns parsed JSON, or null for a 202/204. Retries
 * once on 429/503/504 when Graph says how long to wait and it's short.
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
    const retryAfter = Number(response.headers.get("retry-after")) * 1000;
    if (
      retryable &&
      attempt === 0 &&
      Number.isFinite(retryAfter) &&
      retryAfter <= MAX_RETRY_AFTER_MS
    ) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(retryAfter, 250)));
      continue;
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
