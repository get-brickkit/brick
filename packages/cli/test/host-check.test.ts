import { expect, it } from "bun:test";
import type { Host } from "../src/config";
import { validateConfig } from "../src/config";
import { check, roleFor, type Need } from "../src/host-check";

const NEEDS = {
  schedule: { kind: "schedule", name: "cleanup", service: "jobs" },
  subMinute: {
    kind: "schedule",
    name: "poll",
    service: "jobs",
    subMinute: true,
  },
  listener: { kind: "listener", name: "send-receipt", service: "orders" },
  workflow: { kind: "workflow", name: "refund", service: "orders" },
  engine: { kind: "engine" },
  background: { kind: "background" },
  socket: { kind: "socket", name: "live", service: "chat" },
  rawSocket: { kind: "rawSocket", name: "feed", service: "chat" },
  broker: { kind: "broker", name: "live", service: "chat" },
  database: { kind: "database", name: "catalog" },
  connection: { kind: "connection", name: "ledger" },
  redis: { kind: "redis" },
  redisBroker: { kind: "redisBroker" },
  memory: { kind: "memory" },
  listenerMemory: { kind: "listenerMemory" },
  values: { kind: "values" },
  storage: { kind: "storage" },
  files: { kind: "files", name: "receipts" },
} satisfies Record<string, Need>;

const WORKER =
  'Run a worker on this database with BRICK_ROLE=worker, such as a Vercel Daemon or any server, and set host: { name: "vercel", background: "elsewhere" }.';
const ASLEEP =
  "only while this server is awake, and host.sleeps says that it stops without traffic. Keep one instance running, or start it from outside.";

const PRODUCTION =
  "The check reads the app as it loads here, so set the variables of production for the build.";
const VALUES =
  "warning Brick: values in memory() stay in one instance and are lost when it stops.";

const VERCEL: Partial<Record<keyof typeof NEEDS, string>> = {
  schedule: `error Brick: the schedule 'jobs.cleanup' would never run on Vercel: a function stops between requests, so nothing starts it. ${WORKER}`,
  subMinute: `error Brick: the schedule 'jobs.poll' would never run on Vercel: a function stops between requests, so nothing starts it. ${WORKER}`,
  listener: `error Brick: the listener 'orders.send-receipt' would not run on Vercel: events are recorded, but a function stops between requests, so nothing delivers them. ${WORKER}`,
  workflow: `error Brick: the workflow 'orders.refund' would stop halfway on Vercel: it needs a process that stays up to go on after a sleep or a crash. ${WORKER}`,
  engine: `warning Brick: this app may start workflows, which would stop halfway on Vercel: a workflow needs a process that stays up to go on after a sleep or a crash. ${WORKER}`,
  background:
    "warning Brick: this app may start a background() loop, which does not run on Vercel. Run it in a worker with BRICK_ROLE=worker.",
  socket:
    "warning Brick: the socket 'chat.live' closes when the function reaches its longest duration on Vercel: 5 minutes on Hobby. Brick's client connects again by itself. Add replay to the socket if a missed message matters.",
  rawSocket:
    "warning Brick: the socket 'chat.feed' closes when the function reaches its longest duration on Vercel: 5 minutes on Hobby. The client has to connect again by itself.",
  broker:
    "error Brick: the socket 'chat.live' reaches only the clients of one instance, and Vercel runs many. Give Brick.App({ sockets }) a shared broker, such as redisBroker(), and a secret.",
  database:
    "error Brick: the database 'catalog' is a SQLite file, and Vercel keeps no files: its rows would be lost. Use Postgres.",
  memory: `error Brick: the rate limits and webhook replay checks of this app count in memory(), and Vercel runs many instances, so each would count for itself. Give Brick.App a shared storage, such as redis(). ${PRODUCTION}`,
  listenerMemory: `error Brick: the rate limits of this app's listeners count in memory(), and Vercel runs many instances, so each would count for itself. Give Brick.App a shared storage, such as redis(). ${PRODUCTION}`,
  values: `${VALUES} Use a shared storage such as redis().`,
  storage: `error Brick: the rate limits and webhook replay checks of this app have no storage, so their requests would fail. Give Brick.App a shared storage, such as redis(). ${PRODUCTION}`,
  files:
    "error Brick: the files 'receipts' are kept in a folder, and Vercel keeps no files. Give s3() a bucket.",
};

const DURABLE =
  "Take the storage out, and @brickkit/alchemy keeps the counts in a Durable Object.";

const CLOUDFLARE: Partial<Record<keyof typeof NEEDS, string>> = {
  engine:
    "warning Brick: this app may register workflows in its own layer, which @brickkit/alchemy does not run on Cloudflare. Define each as a listener or a schedule with `run: durable(run)`.",
  connection:
    "error Brick: the database 'ledger' opens its own connection, which a Cloudflare Worker cannot keep, so the deploy stops. Use engine: \"postgres\" and no URL.",
  redis:
    "warning Brick: the storage of this app is redis(), which @brickkit/alchemy does not cover on Cloudflare. Leave it out, and a Durable Object keeps the counts.",
  redisBroker:
    "warning Brick: the sockets of this app use redisBroker(), which @brickkit/alchemy does not cover on Cloudflare. Leave it out, and a Durable Object takes its place.",
  values: `${VALUES} Keep them in a database.`,
  subMinute:
    "error Brick: the schedule 'jobs.poll' can run more than once a minute, and Cloudflare fires at most once a minute. Use an interval of a minute or more, or a cron without seconds.",
  background:
    "warning Brick: this app may start a background() loop, which stops with its isolate on Cloudflare. Run it in a process that stays up, with BRICK_ROLE=worker.",
  database:
    "error Brick: the database 'catalog' is a SQLite file, and a Cloudflare Worker cannot open one. Use Postgres, with engine: \"postgres\" and no URL.",
  memory: `error Brick: the rate limits and webhook replay checks of this app count in memory(), and Cloudflare runs many isolates, so each would count for itself. ${DURABLE} ${PRODUCTION}`,
  listenerMemory: `error Brick: the rate limits of this app's listeners count in memory(), and Cloudflare runs many isolates, so each would count for itself. ${DURABLE} ${PRODUCTION}`,
  files:
    "error Brick: the files 'receipts' are kept in a folder, and a Cloudflare Worker has none. Leave out their driver, and @brickkit/alchemy makes an R2 bucket.",
};

const SLEEPS: Partial<Record<keyof typeof NEEDS, string>> = {
  schedule: `warning Brick: the schedule 'jobs.cleanup' runs ${ASLEEP}`,
  subMinute: `warning Brick: the schedule 'jobs.poll' runs ${ASLEEP}`,
  listener: `warning Brick: the listener 'orders.send-receipt' runs ${ASLEEP}`,
  workflow: `warning Brick: the workflow 'orders.refund' runs ${ASLEEP}`,
  engine: `warning Brick: a workflow of this app may run ${ASLEEP}`,
  background: `warning Brick: a background() loop of this app may run ${ASLEEP}`,
};

const hosts: [string, Host, Partial<Record<keyof typeof NEEDS, string>>][] = [
  ["server", { name: "server" }, {}],
  ["a server that sleeps", { name: "server", sleeps: true }, SLEEPS],
  ["vercel", { name: "vercel", plan: "hobby" }, VERCEL],
  [
    "vercel with a worker",
    { name: "vercel", plan: "hobby", background: "elsewhere" },
    {
      socket: VERCEL.socket,
      rawSocket: VERCEL.rawSocket,
      broker: VERCEL.broker,
      database: VERCEL.database,
      memory: VERCEL.memory,
      values: VERCEL.values,
      storage: VERCEL.storage,
      files: VERCEL.files,
    },
  ],
  ["cloudflare", { name: "cloudflare" }, CLOUDFLARE],
];

for (const [title, host, expected] of hosts)
  it(`says what ${title} cannot run`, () => {
    for (const [key, need] of Object.entries(NEEDS))
      expect({
        [key]: check([need], host).map((f) => `${f.level} ${f.text}`),
      }).toEqual({
        [key]: [expected[key as keyof typeof NEEDS] ?? []].flat(),
      });
  });

it("holds a workflow schedule to Cloudflare's one minute too", () => {
  const found = check(
    [{ kind: "workflow", name: "sync", service: "jobs", subMinute: true }],
    { name: "cloudflare" },
  );
  expect(found.map(({ level }) => level)).toEqual(["error"]);
  expect(found[0]!.text).toContain("can run more than once a minute");
});

it("gives the role api only where the worker has something to take", () => {
  const vercel: Host = { name: "vercel", background: "elsewhere" };
  for (const need of [NEEDS.schedule, NEEDS.listener, NEEDS.workflow])
    expect(roleFor([need, NEEDS.background], vercel)).toEqual({ role: "api" });
  expect(roleFor([NEEDS.background], vercel)).toEqual({
    warning:
      "Brick: this app may start a background() loop in each function as well, because it has no listener or schedule for the worker to take. Set BRICK_ROLE=api there if it emits no events.",
  });
  expect(roleFor([NEEDS.engine], vercel).warning).toStartWith(
    "Brick: this app may take workflow runs in each function as well,",
  );
  expect(roleFor([NEEDS.schedule], { name: "vercel" })).toEqual({});
});

it("names the duration of the plan on Vercel", () => {
  const text = (plan?: "pro") =>
    check([NEEDS.socket], { name: "vercel", plan })[0]!.text;
  expect(text("pro")).toContain("on Vercel: 800 seconds on Pro.");
  expect(text()).toContain(
    "on Vercel: 5 minutes on Hobby and 800 seconds on Pro.",
  );
});

it("takes a host by name or with its options, and no other", () => {
  for (const host of [
    "server",
    "vercel",
    "cloudflare",
    { name: "server", sleeps: true },
    { name: "vercel", plan: "pro", background: "elsewhere" },
  ])
    expect(() => validateConfig({ host })).not.toThrow();
  for (const host of [
    "fly",
    { name: "server", plan: "pro" },
    { name: "vercel", background: "here" },
    { name: "cloudflare", background: "elsewhere" },
    { plan: "pro" },
  ])
    expect(() => validateConfig({ host })).toThrow("host must be");
});
