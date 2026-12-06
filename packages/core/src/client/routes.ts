import type { HttpMethod } from "./http";

// Browser-safe: where the typed client sends a call.

/** The route prefix of actions when the app sets none. */
export const DEFAULT_PREFIX = "/api";

/** Where a caller sends an action's input (the server merges all sources). */
export function inputSource(method: HttpMethod): "query" | "body" {
  return method === "GET" || method === "DELETE" ? "query" : "body";
}

export interface ClientRoute {
  method: HttpMethod;
  path: string;
}

type ServerActionRoute = (
  action: object,
  service: string,
  prefix: string,
) => ClientRoute | false;

let serverActionRoute: ServerActionRoute | undefined;

/**
 * Lets the client call a server-side action as a contract value. Where a
 * server action is mounted depends on server state (plugin bindings), so the
 * server runtime registers its resolver here: a browser bundle never loads it.
 */
export function setServerActionRoute(resolve: ServerActionRoute) {
  serverActionRoute = resolve;
}

export function routeOfServerAction(
  action: object,
  service: string,
  prefix: string,
): ClientRoute | false {
  if (!serverActionRoute)
    throw new Error(
      "[Brick-TS client] A server-side action was passed as the contract, but the server runtime is not loaded: use the generated contract.",
    );
  return serverActionRoute(action, service, prefix);
}
