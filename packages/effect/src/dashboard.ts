import type { DashboardUser } from "./dashboard-identity";

/** Who may open the dashboard that `brick start` serves for monitoring. */
export interface DashboardAuth {
  /**
   * Secrets that let a request in. A browser asks for one in its sign-in
   * prompt (any user name, the secret as the password), and monitors and
   * scripts send `Authorization: Bearer <secret>`. Give several to rotate one
   * while the other still works. Each is at least 16 characters long;
   * `openssl rand -base64 32` makes a good one.
   */
  token?: string | readonly string[];
  /**
   * Your own check, to sign people in with the auth the app already has: read
   * a session cookie, verify a Better Auth or Clerk session, look at a header
   * a proxy adds. It receives the request (method, URL, and headers; no body)
   * and returns `true` to let it in, `false` to refuse it with 401, or a
   * `Response` to send instead, such as a redirect to your login page. If it
   * throws or takes longer than five seconds, the request is refused with 503.
   *
   * Return `{ user: { id, name } }` to let it in and say who it is: requests
   * the dashboard's pages send to the app through `/app/*` carry that user,
   * signed, which the app reads with `ctx.dashboard?.user` in an action or
   * `dashboardUser(request)` in an endpoint.
   *
   * A request is let in when it carries a valid `token`, or when this
   * returns `true`; give both to let monitors in by token and people in by
   * sign-in.
   */
  authorize?: (
    request: Request,
  ) =>
    | boolean
    | Response
    | { user: DashboardUser }
    | Promise<boolean | Response | { user: DashboardUser }>;
}

/**
 * The monitoring dashboard `brick start` serves beside the app, on a port of
 * its own: live requests, logs, errors, and the shape of the service, so it
 * stays reachable when the app's own routes are not. `brick dev` has its own
 * dashboard, set by command line options, and ignores this.
 *
 * Setting it turns on `telemetry`, since the dashboard shows what is traced.
 * While it is on, `ctx.logger` and `console` lines written during a request
 * go to the dashboard instead of the console.
 */
export interface DashboardOptions {
  /** Default 9400. */
  port?: number;
  /**
   * The address to listen on. Default `127.0.0.1`, reachable only from the same
   * machine. In a container use `0.0.0.0`, which needs `auth`: the dashboard
   * will not start on any other address without it.
   */
  host?: string;
  auth?: DashboardAuth;
  /**
   * Days of finished requests to keep on disk, in `.brick/` of the working
   * folder. Default 0: only what happened since the process started, which is
   * lost when it restarts. Needs a folder that outlives the container.
   */
  historyDays?: number;
  /**
   * Show the Schedules and Workflows views, which `brick dev` always has: each
   * schedule's next run and last runs, and the workflow inspector with every
   * run's steps. A signed-in user (one `auth.authorize` returned as
   * `{ user }`) can also run a schedule now, cancel or replay a run, and
   * resume a hook; anyone else the dashboard lets in (by token, or by
   * `authorize` returning `true`) can only look.
   *
   * Default: on when this process dispatches events (`events.dispatch` is not
   * false), off when it only records them, since another process runs its
   * schedules and workflows. Set `true` on such a process to see them anyway:
   * they are read-only there, for everyone, with a note that another process
   * runs them.
   */
  inspector?: boolean;
  /**
   * Let a coding agent (Claude Code, Cursor, Codex) read the dashboard's data
   * over MCP at `/mcp`, while it debugs: requests, traces, logs, errors and the
   * app's architecture. Default false; `brick dev` always has it, since it only
   * listens on this machine. Its own tools only read, even for a signed-in
   * user, and it passes the same checks as the rest of the dashboard: the agent sends
   * `Authorization: Bearer <token>` with one of `auth.token`.
   *
   * What the agent reads goes to its model provider: request paths and
   * messages, log lines (which can hold what your users typed), error stacks,
   * and span attributes such as SQL text. Turn it on only for a dashboard
   * whose data you are willing to send there.
   *
   * A tool marked `dashboard: true` is offered there too, through
   * `DASHBOARD_MCP_ROUTE`.
   */
  mcp?: boolean;
  /**
   * How this instance's requests and logs are tagged once it copies its
   * peers' history (`peers`). Default `"local"`.
   */
  name?: string;
  /**
   * Other instances of the same app whose request history this dashboard
   * copies into its own, every `peerSyncMinutes`, so its history views show
   * all of them, each request tagged with its instance. It asks each peer's
   * dashboard for its requests with the peer's token, and only reads. A peer
   * that does not answer is shown as failing, and caught up on the next copy.
   * Needs `historyDays`: the copies are kept on disk with this instance's
   * own. The live view, Errors, Schedules and Workflows stay this
   * instance's own.
   */
  peers?: readonly DashboardPeer[];
  /** Minutes between copies of the peers' history. Default 5. */
  peerSyncMinutes?: number;
}

/** Another instance's dashboard, which `dashboard.peers` reads. */
export interface DashboardPeer {
  /** How its rows are tagged, such as `"india"`. Letters, digits, `-` and `_`. */
  name: string;
  /** The address its dashboard is served at, such as `https://brick-in.example.com`. */
  url: string;
  /** One of the peer's `dashboard.auth.token`, sent as `Authorization: Bearer`. */
  token: string;
}

/** Where the app answers MCP for the dashboard's `/mcp`, to a request the dashboard signed. */
export const DASHBOARD_MCP_ROUTE = "/_brick/dashboard/mcp";

/** The dashboard's own MCP tools. */
export const DASHBOARD_MCP_TOOLS = [
  "summary",
  "list_requests",
  "get_trace",
  "list_errors",
  "app_overview",
  "search_logs",
  "list_reloads",
  "list_schedules",
  "list_runs",
  "get_run",
  "get_openapi",
  "list_docs",
  "read_doc",
] as const;

const MIN_TOKEN_LENGTH = 16;

/**
 * Check what `brick()` was given, and freeze it. The secrets sit behind a getter
 * that is not enumerable, so logging or serializing the application definition
 * does not print them.
 */
export function normalizeDashboard(
  options: DashboardOptions | undefined,
): DashboardOptions | undefined {
  if (options === undefined) return undefined;
  const {
    port,
    host,
    auth,
    historyDays,
    inspector,
    mcp,
    name,
    peers,
    peerSyncMinutes,
  } = options;
  if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 1 || port > 65535)
  )
    throw new Error(
      `Brick: dashboard port must be an integer from 1 to 65535, not ${String(port)}.`,
    );
  if (host !== undefined && (typeof host !== "string" || host.trim() === ""))
    throw new Error(
      "Brick: dashboard host must be an address, such as '0.0.0.0'.",
    );
  if (
    historyDays !== undefined &&
    (!Number.isInteger(historyDays) || historyDays < 0)
  )
    throw new Error(
      `Brick: dashboard historyDays must be a whole number of days, not ${String(historyDays)}.`,
    );
  if (inspector !== undefined && typeof inspector !== "boolean")
    throw new Error("Brick: dashboard inspector must be true or false.");
  if (mcp !== undefined && typeof mcp !== "boolean")
    throw new Error("Brick: dashboard mcp must be true or false.");
  if (
    name !== undefined &&
    (typeof name !== "string" || !INSTANCE_NAME.test(name))
  )
    throw new Error(
      `Brick: dashboard name must be letters, digits, '-' and '_', not ${JSON.stringify(name)}.`,
    );
  const peerList =
    peers === undefined ? undefined : normalizePeers(peers, name);
  if (peerList && peerList.length > 0 && !(Number(historyDays) > 0))
    throw new Error(
      "Brick: dashboard peers need historyDays: the copies of their requests are kept on disk.",
    );
  if (
    peerSyncMinutes !== undefined &&
    (typeof peerSyncMinutes !== "number" ||
      !(peerSyncMinutes > 0 && peerSyncMinutes <= MAX_SYNC_MINUTES))
  )
    throw new Error(
      `Brick: dashboard peerSyncMinutes must be more than 0 and at most ${MAX_SYNC_MINUTES} minutes, not ${String(peerSyncMinutes)}.`,
    );
  const normalized: DashboardOptions = {
    ...(port !== undefined ? { port } : {}),
    ...(host !== undefined ? { host: host.trim() } : {}),
    ...(historyDays !== undefined ? { historyDays } : {}),
    ...(inspector !== undefined ? { inspector } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(peerSyncMinutes !== undefined ? { peerSyncMinutes } : {}),
  };
  if (auth !== undefined) {
    if (typeof auth !== "object" || auth === null)
      throw new Error("Brick: dashboard auth must be an object.");
    if (
      auth.token !== undefined &&
      typeof auth.token !== "string" &&
      !Array.isArray(auth.token)
    )
      throw new Error(
        "Brick: dashboard token must be a string or an array of strings.",
      );
    const tokens =
      auth.token === undefined
        ? undefined
        : typeof auth.token === "string"
          ? [auth.token]
          : [...auth.token];
    if (
      tokens?.some(
        (token) => typeof token !== "string" || token.length < MIN_TOKEN_LENGTH,
      )
    )
      throw new Error(
        `Brick: a dashboard token must be at least ${MIN_TOKEN_LENGTH} characters. Try: openssl rand -base64 32`,
      );
    if (auth.authorize !== undefined && typeof auth.authorize !== "function")
      throw new Error("Brick: dashboard authorize must be a function.");
    if ((tokens === undefined || tokens.length === 0) && !auth.authorize)
      throw new Error(
        "Brick: dashboard auth needs a token or an authorize function.",
      );
    const secrets = Object.freeze({
      ...(tokens ? { token: Object.freeze(tokens) } : {}),
      ...(auth.authorize ? { authorize: auth.authorize } : {}),
    });
    // A getter, so inspecting the object (Bun prints hidden fields too) shows
    // `[Getter]` and not the secrets.
    Object.defineProperty(normalized, "auth", {
      enumerable: false,
      get: () => secrets,
    });
  }
  if (peerList !== undefined)
    // Hidden like `auth`: each peer carries its token.
    Object.defineProperty(normalized, "peers", {
      enumerable: false,
      get: () => peerList,
    });
  return Object.freeze(normalized);
}

/** The longest timer interval Node and Bun keep (2^31 - 1 ms), in whole minutes. */
const MAX_SYNC_MINUTES = 35_791;

const INSTANCE_NAME = /^[\w-]{1,64}$/;

function normalizePeers(
  peers: readonly DashboardPeer[],
  self: string | undefined,
): readonly DashboardPeer[] {
  if (!Array.isArray(peers))
    throw new Error("Brick: dashboard peers must be an array.");
  const names = new Set([self ?? "local"]);
  return Object.freeze(
    peers.map((peer) => {
      const { name, url, token } = peer ?? ({} as DashboardPeer);
      if (typeof name !== "string" || !INSTANCE_NAME.test(name))
        throw new Error(
          `Brick: a dashboard peer's name must be letters, digits, '-' and '_', not ${JSON.stringify(name)}.`,
        );
      if (names.has(name))
        throw new Error(
          `Brick: dashboard peer '${name}' has the name of another instance; give each its own.`,
        );
      names.add(name);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(
          `Brick: dashboard peer '${name}' needs a url, such as 'https://brick-in.example.com'.`,
        );
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
        throw new Error(
          `Brick: dashboard peer '${name}' url must be http or https.`,
        );
      if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH)
        throw new Error(
          `Brick: dashboard peer '${name}' needs its dashboard token (at least ${MIN_TOKEN_LENGTH} characters).`,
        );
      return Object.freeze({
        name,
        url: parsed.origin + parsed.pathname.replace(/\/+$/, ""),
        token,
      });
    }),
  );
}
