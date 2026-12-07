import type { HttpMethod } from "./http";

// Browser-safe: where the typed client sends a call.

/** The route prefix of actions when the app sets none. */
export const DEFAULT_PREFIX = "/api";

/** Where a caller sends an action's input (the server merges all sources). */
export function inputSource(method: HttpMethod): "query" | "body" {
  return method === "GET" || method === "DELETE" ? "query" : "body";
}
