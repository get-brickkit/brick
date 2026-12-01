import type { Returns } from "./effect";

/** What `brick({ onResponse })` receives for every response. */
export interface ResponseHookContext {
  request: Request;
  status: number;
  /** A copy of the response's headers: set, append or delete, and the response is sent with them. */
  headers: Headers;
}

/** What `brick({ onError })` receives for a request Brick answered with a 5xx. */
export interface ErrorHookContext {
  /** What failed: the error an action threw, or a declared error with a 5xx status. */
  error: unknown;
  request: Request;
  /** The response Brick built: the error JSON, with its trace headers. */
  response: Response;
}

export type OnResponse = (context: ResponseHookContext) => Returns<unknown>;
export type OnError = (context: ErrorHookContext) => Returns<Response | void>;

// The error behind each 5xx answer, for `onError`.
const failures = new WeakMap<object, unknown>();

/** Remember what failed for a request, when the answer is a 5xx. */
export function noteFailure(request: unknown, error: unknown, status: number) {
  if (status >= 500 && request instanceof Request) failures.set(request, error);
}

/** Whether `request` ended in a 5xx with an error, and which. */
export const failureOf = (request: Request) =>
  failures.has(request) ? { error: failures.get(request) } : undefined;

/** The same response with other headers. */
export const withHeaders = (response: Response, headers: Headers) =>
  new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

/** What an `onError` replacement keeps of the response it replaces, unless it sets its own. */
export function keepTraceIds(replacement: Response, replaced: Response) {
  const headers = new Headers(replacement.headers);
  for (const name of ["x-trace-id", "x-request-id", "traceparent"]) {
    const value = replaced.headers.get(name);
    if (value !== null && !headers.has(name)) headers.set(name, value);
  }
  return withHeaders(replacement, headers);
}
