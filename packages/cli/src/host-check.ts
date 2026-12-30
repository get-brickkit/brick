/**
 * What an app uses that its host cannot run. `brick add`, `brick lint` and
 * `brick build` call `check`, and the texts live here alone.
 */
import { dirname } from "node:path";
import type * as Brick from "@brickkit/core";
import type { Host, HostSetting } from "./config";

type Kind =
  | "schedule"
  | "listener"
  | "workflow"
  /** A workflow engine in a layer, with no listener or schedule that is a workflow. */
  | "engine"
  | "background"
  | "socket"
  | "rawSocket"
  /** A typed socket of an app without a shared broker. */
  | "broker"
  /** A SQLite file. */
  | "database"
  /** Another database with its own connection: SQLite in memory, or Postgres with a URL. */
  | "connection"
  /** A `redis()` storage. */
  | "redis"
  | "redisBroker"
  /** A rate limit or a replay check of a request that counts in each process. */
  | "memory"
  /** The same of a listener, when no request's counts there too. */
  | "listenerMemory"
  /** A storage in each process that only holds the app's own values. */
  | "values"
  /** A rate limit or a replay check with no storage. */
  | "storage"
  /** The same of listeners alone. */
  | "listenerStorage"
  /** A file storage in a local folder. */
  | "files";

/** One thing that an app uses and that a host may not give. */
export interface Need {
  readonly kind: Kind;
  /** The name it was defined with. */
  readonly name?: string;
  /** The service that defines it. */
  readonly service?: string;
  /** A schedule that can be due more than once in a minute. */
  readonly subMinute?: boolean;
  /** The app itself leaves it to another process. */
  readonly left?: boolean;
}

export interface Finding {
  /** An error is work that would never run, data that would be lost, or a protection that would stop. */
  readonly level: "error" | "warning";
  readonly text: string;
  readonly need: Need;
}

/** The host that the config or `--host` names: `server` without one. */
export const hostOf = (setting: HostSetting | undefined): Host =>
  typeof setting === "object" ? setting : { name: setting ?? "server" };

/** Whether `check` can find anything for `host`. */
export const canFind = (host: Host) =>
  host.name !== "server" || host.sleeps === true;

type Rule = (need: Need, host: Host) => [Finding["level"], string] | undefined;

/** The name in quotes: `jobs.cleanup`. */
const named = ({ name = "", service }: Need) =>
  `'${!service || name.startsWith(`${service}.`) ? name : `${service}.${name}`}'`;

const WORKER =
  'Run a worker on this database with BRICK_ROLE=worker, such as a Vercel Daemon or any server, and set host: { name: "vercel", background: "elsewhere" }.';

const DURATION = {
  hobby: "5 minutes on Hobby",
  pro: "800 seconds on Pro",
  enterprise: "800 seconds on Enterprise",
};

const duration = (host: Host) =>
  (host.name === "vercel" && host.plan && DURATION[host.plan]) ||
  `${DURATION.hobby} and ${DURATION.pro}`;

const closes = (need: Need, host: Host) =>
  `Brick: the socket ${named(need)} closes when the function reaches its longest duration on Vercel: ${duration(host)}.`;

/** A build reads the app with its own variables, and `redis()` is often picked by one. */
const PRODUCTION =
  "The check reads the app as it loads here, so set the variables of production for the build.";

const counts =
  (what: string, hostRuns: string, fix: string): Rule =>
  () => [
    "error",
    `Brick: ${what} count in memory(), and ${hostRuns}, so each would count for itself. ${fix} ${PRODUCTION}`,
  ];

const REQUESTS = "the rate limits and webhook replay checks of this app";
const LISTENERS = "the rate limits of this app's listeners";

const missing =
  (what: string, so: string): Rule =>
  () => [
    "error",
    `Brick: ${what} have no storage, so ${so}. Give Brick.App a shared storage, such as redis(). ${PRODUCTION}`,
  ];

const onVercel = (what: string) =>
  counts(
    what,
    "Vercel runs many instances",
    "Give Brick.App a shared storage, such as redis().",
  );

const onCloudflare = (what: string) =>
  counts(
    what,
    "Cloudflare runs many isolates",
    "Take the storage out, and @brickkit/alchemy keeps the counts in a Durable Object.",
  );

const kept =
  (fix: string): Rule =>
  () => [
    "warning",
    `Brick: values in memory() stay in one instance and are lost when it stops. ${fix}`,
  ];

const tooOften: Rule = (need) =>
  need.subMinute
    ? [
        "error",
        `Brick: the schedule ${named(need)} can run more than once a minute, and Cloudflare fires at most once a minute. Use an interval of a minute or more, or a cron without seconds.`,
      ]
    : undefined;

const stopsOnVercel: Rule = (need) => [
  "error",
  `Brick: the workflow ${named(need)} would stop halfway on Vercel: it needs a process that stays up to go on after a sleep or a crash. ${WORKER}`,
];

const asleep =
  (what: (need: Need) => string): Rule =>
  (need) => [
    "warning",
    `Brick: ${what(need)} only while this server is awake, and host.sleeps says that it stops without traffic. Keep one instance running, or start it from outside.`,
  ];

/** What each host cannot run, or runs with a limit. What is not here works there. */
const HOSTS: Record<Host["name"], Partial<Record<Kind, Rule>>> = {
  // These rules count only with `sleeps`: a server that stays up runs everything.
  server: {
    schedule: asleep((need) => `the schedule ${named(need)} runs`),
    listener: asleep((need) => `the listener ${named(need)} runs`),
    workflow: asleep((need) => `the workflow ${named(need)} runs`),
    engine: asleep(() => "a workflow of this app may run"),
    background: asleep(() => "a background() loop of this app may run"),
  },
  vercel: {
    schedule: (need) => [
      "error",
      `Brick: the schedule ${named(need)} would never run on Vercel: a function stops between requests, so nothing starts it. ${WORKER}`,
    ],
    listener: (need) => [
      "error",
      `Brick: the listener ${named(need)} would not run on Vercel: events are recorded, but a function stops between requests, so nothing delivers them. ${WORKER}`,
    ],
    workflow: stopsOnVercel,
    engine: () => [
      "warning",
      `Brick: this app may start workflows, which would stop halfway on Vercel: a workflow needs a process that stays up to go on after a sleep or a crash. ${WORKER}`,
    ],
    background: () => [
      "warning",
      "Brick: this app may start a background() loop, which does not run on Vercel. Run it in a worker with BRICK_ROLE=worker.",
    ],
    socket: (need, host) => [
      "warning",
      `${closes(need, host)} Brick's client connects again by itself. Add replay to the socket if a missed message matters.`,
    ],
    rawSocket: (need, host) => [
      "warning",
      `${closes(need, host)} The client has to connect again by itself.`,
    ],
    broker: (need) => [
      "error",
      `Brick: the socket ${named(need)} reaches only the clients of one instance, and Vercel runs many. Give Brick.App({ sockets }) a shared broker, such as redisBroker(), and a secret.`,
    ],
    database: (need) => [
      "error",
      `Brick: the database ${named(need)} is a SQLite file, and Vercel keeps no files: its rows would be lost. Use Postgres.`,
    ],
    memory: onVercel(REQUESTS),
    listenerMemory: onVercel(LISTENERS),
    values: kept("Use a shared storage such as redis()."),
    storage: missing(REQUESTS, "their requests would fail"),
    listenerStorage: missing(LISTENERS, "their deliveries would fail"),
    files: (need) => [
      "error",
      `Brick: the files ${named(need)} are kept in a folder, and Vercel keeps no files. Give s3() a bucket.`,
    ],
  },
  // @brickkit/alchemy runs listeners, schedules, workflows and sockets there, and gives an app without storage one.
  cloudflare: {
    schedule: tooOften,
    workflow: tooOften,
    engine: () => [
      "warning",
      "Brick: this app may register workflows in its own layer, which @brickkit/alchemy does not run on Cloudflare. Define each as a listener or a schedule with `run: durable(run)`.",
    ],
    background: () => [
      "warning",
      "Brick: this app may start a background() loop, which stops with its isolate on Cloudflare. Run it in a process that stays up, with BRICK_ROLE=worker.",
    ],
    database: (need) => [
      "error",
      `Brick: the database ${named(need)} is a SQLite file, and a Cloudflare Worker cannot open one. Use Postgres, with engine: "postgres" and no URL.`,
    ],
    connection: (need) => [
      "error",
      `Brick: the database ${named(need)} opens its own connection, which a Cloudflare Worker cannot keep, so the deploy stops. Use engine: "postgres" and no URL.`,
    ],
    redis: () => [
      "warning",
      "Brick: the storage of this app is redis(), which @brickkit/alchemy does not cover on Cloudflare. Leave it out, and a Durable Object keeps the counts.",
    ],
    redisBroker: () => [
      "warning",
      "Brick: the sockets of this app use redisBroker(), which @brickkit/alchemy does not cover on Cloudflare. Leave it out, and a Durable Object takes its place.",
    ],
    memory: onCloudflare(REQUESTS),
    listenerMemory: onCloudflare(LISTENERS),
    values: kept("Keep them in a database."),
    files: (need) => [
      "error",
      `Brick: the files ${named(need)} are kept in a folder, and a Cloudflare Worker has none. Leave out their driver, and @brickkit/alchemy makes an R2 bucket.`,
    ],
  },
};

/** What `background: "elsewhere"` moves to the worker. */
const IN_THE_WORKER: ReadonlySet<Kind> = new Set([
  "schedule",
  "listener",
  "workflow",
  "engine",
  "background",
  "listenerMemory",
  "listenerStorage",
]);

/** What an app without `dispatch` leaves to the process that delivers. */
const DELIVERED: ReadonlySet<Kind> = new Set([
  "schedule",
  "listener",
  "workflow",
  "listenerMemory",
  "listenerStorage",
]);

/** What `host` cannot run of `needs`, in the order of `needs`. */
export function check(needs: readonly Need[], host: Host): Finding[] {
  if (!canFind(host)) return [];
  const elsewhere = "background" in host && host.background === "elsewhere";
  return needs.flatMap((need) => {
    if (need.left || (elsewhere && IN_THE_WORKER.has(need.kind))) return [];
    const found = HOSTS[host.name][need.kind]?.(need, host);
    return found ? [{ level: found[0], text: found[1], need }] : [];
  });
}

/**
 * The role of a build's output with a worker beside it. An `api` app that loaded
 * no listener and no schedule refuses to emit, so it keeps the default role.
 */
export function roleFor(
  needs: readonly Need[],
  host: Host,
): { role?: "api"; warning?: string } {
  if (!("background" in host) || host.background !== "elsewhere") return {};
  const uses = (...kinds: Kind[]) =>
    needs.some(({ kind }) => kinds.includes(kind));
  if (uses("schedule", "listener", "workflow")) return { role: "api" };
  // In a role that the app sets itself, none of it starts.
  const starts = (kind: Kind) =>
    needs.some((need) => need.kind === kind && !need.left);
  const work = starts("background")
    ? "start a background() loop"
    : starts("engine")
      ? "take workflow runs"
      : undefined;
  if (!work) return {};
  return {
    warning: `Brick: this app may ${work} in each function as well, because it has no listener or schedule for the worker to take. Set BRICK_ROLE=api there if it emits no events.`,
  };
}

const subMinute = ({
  every,
  cron,
}: import("@brickkit/core/host").AppNeeds["schedules"][number]) =>
  every === undefined
    ? cron !== undefined && (cron.seconds.size !== 1 || !cron.seconds.has(0))
    : every < 60_000;

const leaving = (needs: readonly Need[], kinds: ReadonlySet<Kind>): Need[] =>
  needs.map((need) => (kinds.has(need.kind) ? { ...need, left: true } : need));

/** What a loaded app uses, asked of the app's own core. */
export async function needsFrom(app: Brick.App, entry: string) {
  const core: typeof import("@brickkit/core/host") = await import(
    Bun.resolveSync("@brickkit/core/host", dirname(entry))
  );
  const uses = core.needsOf(app);
  const needs: Need[] = [];
  let workflows = 0;
  for (const service of app.definition.services) {
    const add = (kind: Kind, name: string, more?: Partial<Need>) =>
      needs.push({ kind, name, service: service.name, ...more });
    for (const schedule of uses.schedules) {
      if (schedule.service !== service.name) continue;
      if (schedule.workflow) workflows++;
      if (!schedule.enabled) continue;
      add(schedule.workflow ? "workflow" : "schedule", schedule.name, {
        subMinute: subMinute(schedule),
      });
    }
    for (const listener of service.listListeners()) {
      if (listener.workflow) workflows++;
      add(listener.workflow ? "workflow" : "listener", listener.name);
    }
    for (const socket of app.definition.sockets) {
      if (socket.service !== service.name) continue;
      add("socket", socket.name);
      if (uses.localBroker) add("broker", socket.name);
    }
    for (const route of app.rawSockets().routes)
      if (route.service === service.name) add("rawSocket", route.name);
  }
  // An older core says nothing of these.
  if (uses.workflows && !workflows) needs.push({ kind: "engine" });
  if (uses.background) needs.push({ kind: "background" });
  for (const name of uses.sqliteFiles ?? [])
    needs.push({ kind: "database", name });
  for (const name of uses.ownConnections ?? [])
    needs.push({ kind: "connection", name });
  if (uses.redisStorage) needs.push({ kind: "redis" });
  if (uses.redisBroker) needs.push({ kind: "redisBroker" });
  if (uses.memoryStorage) needs.push({ kind: "memory" });
  else if (uses.memoryListeners) needs.push({ kind: "listenerMemory" });
  if (uses.memoryValues) needs.push({ kind: "values" });
  if (uses.storage)
    needs.push({ kind: uses.listenerStorage ? "listenerStorage" : "storage" });
  for (const { name, dir } of uses.localFiles ?? [])
    needs.push({ kind: "files", name: name ?? dir });
  // What the app itself leaves to another process: all of it in the role `api`.
  if (app.role === "api") return leaving(needs, IN_THE_WORKER);
  if (app.definition.events?.dispatch !== false) return needs;
  // It delivers nothing, but an engine still takes the runs of its workflows.
  if (needs.some(({ kind }) => kind === "workflow"))
    needs.push({ kind: "engine" });
  return leaving(needs, DELIVERED);
}
