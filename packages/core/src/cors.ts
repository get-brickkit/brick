/** The origin a browser saw, so TLS-terminating proxies still pass the same-origin check. */
export function publicOrigin(request: Request): string {
  // Browsers cannot set X-Forwarded-* on a WebSocket handshake, so a cross-site page cannot forge a match.
  const forwarded = (name: string) =>
    request.headers.get(name)?.split(",")[0]?.trim() || undefined;
  const url = new URL(request.url);
  const proto = forwarded("x-forwarded-proto");
  return `${proto ? `${proto}:` : url.protocol}//${forwarded("x-forwarded-host") ?? url.host}`;
}

/**
 * Which origins may call the app: an exact origin (`"https://app.example.com"`),
 * a list of them, or a predicate. `true` allows only the app's own origin.
 */
export type CorsOrigin =
  | true
  | string
  | readonly string[]
  | ((origin: string, request: Request) => boolean);

/** `Brick.App({ cors })`: an origin rule, or the rule plus `credentials`. */
export type CorsOptions =
  | CorsOrigin
  | {
      /** Default `true`: the app's own origin only. */
      origin?: CorsOrigin;
      /** Send `Access-Control-Allow-Credentials: true` to allowed origins (cookies, auth headers). */
      credentials?: boolean;
    };

const METHODS = "GET, POST, PUT, PATCH, DELETE";

/**
 * What `Brick.App({ cors })` does with a request: the headers to add to its
 * response, and, for a preflight, the response to give instead of routing. An
 * origin that doesn't match gets no `Access-Control-Allow-Origin`, so the
 * browser blocks it; origins are compared exactly and never reflected unless
 * the rule allows them.
 *
 * @throws When the rule lists the origin `"*"`.
 */
export function corsHook(cors: CorsOptions) {
  const { origin = true, credentials = false } =
    typeof cors === "object" && !Array.isArray(cors)
      ? (cors as Exclude<CorsOptions, CorsOrigin>)
      : { origin: cors as CorsOrigin };
  const list =
    typeof origin === "string"
      ? [origin]
      : Array.isArray(origin)
        ? (origin as readonly string[])
        : undefined;
  if (list?.includes("*"))
    throw new Error(
      'Brick: cors origin "*" is not supported. List the origins, or pass a predicate.',
    );
  const allows = (from: string, request: Request) =>
    origin === true
      ? from === publicOrigin(request)
      : typeof origin === "function"
        ? origin(from, request) === true
        : list!.includes(from);

  return (
    request: Request,
  ): { headers: Record<string, string>; preflight?: Response } => {
    const from = request.headers.get("origin");
    if (from === null) return { headers: {} };
    const headers: Record<string, string> = { vary: "Origin" };
    if (allows(from, request)) {
      headers["access-control-allow-origin"] = from;
      if (credentials) headers["access-control-allow-credentials"] = "true";
      headers["access-control-expose-headers"] = "Retry-After";
    }
    const preflight =
      request.method === "OPTIONS" &&
      request.headers.has("access-control-request-method");
    if (!preflight) return { headers };
    if (headers["access-control-allow-origin"]) {
      headers["access-control-allow-methods"] = METHODS;
      const requested = request.headers.get("access-control-request-headers");
      if (requested) headers["access-control-allow-headers"] = requested;
    }
    return { headers, preflight: new Response(null, { status: 204, headers }) };
  };
}
