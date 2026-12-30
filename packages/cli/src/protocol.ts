import { createHmac, randomBytes } from "node:crypto";
import type * as Brick from "@brickkit/core";

// What the CLI shares with a running app by name: the `Symbol.for` keys, the
// header the dashboard signs, the route of its MCP endpoint. `@brickkit/core`
// holds the same. The CLI keeps its own
// copy, so it loads no app package: an app's tree may hold a different copy of
// drizzle-orm than the CLI's. test/protocol.test.ts holds the copy to the
// package's.

/** `Symbol.for` names shared through globalThis with the app. */
export const GLOBAL_SYMBOL = {
  /** Set by the CLI while a dashboard collects logs. */
  logsCapture: "brickkit.logs.capture",
  /** The app's function that records a log line on the running span. */
  logsRecord: "brickkit.logs.record",
  /** The set of running event hubs, so the CLI can stop them all. */
  eventsStarted: "brickkit.events.started",
  /** The key the dashboard signs `/app/*` identities with. */
  dashboardKey: "brickkit.dashboard.key",
  /** Set by `brick build --compile` while it loads the app, which fills it with the code of its decoders. */
  decodersWanted: "brickkit.core.decoders.wanted",
  builtHost: "brickkit.core.built-host",
} as const;

/** The header the dashboard's `/app/*` proxy signs the identity into. */
export const DASHBOARD_IDENTITY_HEADER = "x-brick-dashboard";
/** How `brick dev` hands the signing key to the app's process. */
export const DASHBOARD_KEY_ENV = "BRICK_DASHBOARD_KEY";
/** Where an app serves the tools the dashboard's MCP endpoint forwards to. */
export const DASHBOARD_MCP_ROUTE = "/_brick/dashboard/mcp";

const SIGNATURE_TTL_MS = 60_000;
const KEY = Symbol.for(GLOBAL_SYMBOL.dashboardKey);
const global = globalThis as Record<symbol, string | undefined>;
const handedOver = process.env[DASHBOARD_KEY_ENV];
if (handedOver) {
  global[KEY] = handedOver;
  delete process.env[DASHBOARD_KEY_ENV];
}

/**
 * The key the dashboard signs identities with: random per process, or the one
 * `brick dev` or the Vite plugin handed the app.
 */
export function dashboardKey(): string {
  return (global[KEY] ??= randomBytes(32).toString("base64url"));
}

const sign = (claims: object, now: number): string => {
  const payload = Buffer.from(
    JSON.stringify({ ...claims, exp: now + SIGNATURE_TTL_MS }),
  ).toString("base64url");
  const mac = createHmac("sha256", dashboardKey()).update(payload).digest();
  return `${payload}.${mac.toString("base64url")}`;
};

/** The header value for an identity: `<base64url(json)>.<hmac>`. */
export function signDashboardIdentity(
  identity: Brick.DashboardIdentity,
  now = Date.now(),
): string {
  return sign({ user: identity.user }, now);
}

/** The header value for a call the dashboard's `/mcp` forwards to the app: scoped to the MCP route. */
export function signDashboardMcp(
  caller: Brick.DashboardMcpCaller,
  now = Date.now(),
): string {
  return sign({ user: caller.user, scope: "mcp", write: caller.write }, now);
}

/** Stop every events hub started in this process, by any copy of the framework, and wait for their deliveries. */
export async function stopAllEvents(): Promise<void> {
  const started = (globalThis as Record<symbol, unknown>)[
    Symbol.for(GLOBAL_SYMBOL.eventsStarted)
  ] as Set<{ stop(): Promise<void> }> | undefined;
  const results = await Promise.allSettled(
    [...(started ?? [])].map((hub) => hub.stop()),
  );
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

/** Whether `name` is the CRUD event of one of `resources`: `<resource>.create|update|delete`. */
export function isCrudEvent(
  name: string,
  resources: readonly string[],
): boolean {
  const dot = name.indexOf(".");
  return (
    dot > 0 &&
    ["create", "update", "delete"].includes(name.slice(dot + 1)) &&
    resources.includes(name.slice(0, dot))
  );
}
