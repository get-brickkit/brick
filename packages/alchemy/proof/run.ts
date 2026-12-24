// Runs a real app on workerd through `alchemy dev`, and checks what the package promises. Nothing leaves this machine:
// Alchemy gets an empty environment and a HOME of its own, so it sees no account.
//
//   docker run -d --name brick-proof-pg -e POSTGRES_PASSWORD=brick -p 55444:5432 postgres:19-alpine -c max_connections=500
//   bun run build && bun packages/alchemy/proof/run.ts
//
// It takes about three minutes, as it waits for the clock's minutes and kills the runtime once. CI does not run it.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { syncSchema } from "@brickkit/core";
import * as PgClient from "@effect/sql-pg/PgClient";
import { SQL } from "bun";
import { Effect, Layer, Redacted } from "effect";
import { ledgerDb, shopDb } from "./src/app";

const POSTGRES = "postgres://postgres:brick@127.0.0.1:55444";
const URL_ = "http://localhost:1337";
const failures: string[] = [];
const check = (what: string, ok: boolean, found?: unknown) => {
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}${found === undefined ? "" : `: ${typeof found === "string" ? found : JSON.stringify(found)}`}`,
  );
  if (!ok) failures.push(what);
};
const until = async (
  what: string,
  done: () => Promise<boolean>,
  seconds = 30,
) => {
  const started = Date.now();
  while (!(await done())) {
    if (Date.now() - started > seconds * 1000) {
      check(`${what} within ${seconds} s`, false);
      return Infinity;
    }
    await Bun.sleep(100);
  }
  return Date.now() - started;
};

// ── the databases ──────────────────────────────────────────────────────
const admin = new SQL(`${POSTGRES}/postgres`);
for (const name of ["shop", "ledger"]) {
  await admin.unsafe(`drop database if exists ${name} with (force)`);
  await admin.unsafe(`create database ${name}`);
}
await admin.end();
for (const database of [shopDb, ledgerDb])
  await Effect.runPromise(
    syncSchema(database as never).pipe(
      Effect.provide(
        (database.layer as Layer.Layer<never, unknown, any>).pipe(
          Layer.provide(
            Layer.effect(database.Client as never)(
              PgClient.PgClient as never,
            ).pipe(
              Layer.provide(
                PgClient.layer({
                  url: Redacted.make(`${POSTGRES}/${database.name}`),
                }),
              ),
            ),
          ),
        ),
      ),
    ) as Effect.Effect<void>,
  );
const shop = new SQL(`${POSTGRES}/shop`);
const ledger = new SQL(`${POSTGRES}/ledger`);
const count = async (query: Promise<any[]>) => Number((await query)[0].count);
const open = async () =>
  (await count(
    shop`select count(*) from brick_outbox where status <> 'delivered'`,
  )) +
  (await count(
    ledger`select count(*) from brick_outbox where status <> 'delivered'`,
  ));

// ── the Worker ─────────────────────────────────────────────────────────
const home = mkdtempSync(join(import.meta.dir, ".home-"));
rmSync(join(import.meta.dir, ".alchemy"), { recursive: true, force: true });
let log = "";
let dev: { child: Bun.Subprocess; text: () => string } | undefined;
const boot = async (env: Record<string, string>) => {
  const file = join(home, `dev-${Date.now()}.log`);
  const child = Bun.spawn(
    [
      join(import.meta.dir, "../node_modules/.bin/alchemy"),
      "dev",
      "alchemy.run.ts",
      "--no-input",
      "--stage",
      "local",
    ],
    {
      cwd: import.meta.dir,
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        CI: "true",
        TERM: "dumb",
        ...env,
      },
      stdout: Bun.file(file),
      stderr: Bun.file(`${file}.err`),
    },
  );
  const text = () =>
    readFileSync(file, "utf8") + readFileSync(`${file}.err`, "utf8");
  // Before the wait, so a start that fails is stopped and its log is kept.
  log = file;
  const running = (dev = { child, text });
  const started = Date.now();
  while (!/Done: |run failed/.test(text())) {
    if (Date.now() - started > 90_000 || child.exitCode !== null)
      throw new Error(`alchemy dev did not start:\n${text().slice(-3000)}`);
    await Bun.sleep(200);
  }
  return running;
};
/** The processes below `root`, which this script started. */
const below = (root: number): { pid: number; command: string }[] => {
  const rows = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,command="])
    .stdout.toString()
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .flatMap((m) =>
      m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }] : [],
    );
  const find = (parent: number): typeof rows =>
    rows
      .filter(({ ppid }) => ppid === parent)
      .flatMap((row) => [row, ...find(row.pid)]);
  return find(root);
};
const stop = async () => {
  if (!dev) return;
  const { child } = dev;
  dev = undefined;
  const children = below(child.pid);
  child.kill("SIGINT");
  await child.exited;
  await Bun.sleep(500);
  const left = children.filter(({ pid }) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  check("the runtime ends with no process left", left.length === 0, left);
};
const post = (path: string, body: unknown) =>
  fetch(`${URL_}/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const config = { STRIPE_KEY: "sk_proof", MAIL_KEY: "mail_proof" };

try {
  const without = await boot({});
  check(
    "a missing config stops the deploy, by name",
    without.text().includes("Missing required config: STRIPE_KEY"),
  );
  await stop();
  const partial = await boot({ STRIPE_KEY: "sk_proof" });
  check(
    "so does one that only the app lists",
    partial.text().includes("Missing required config: MAIL_KEY"),
  );
  await stop();
  const cached = await boot({ ...config, HYPERDRIVE_CACHE: "on" });
  check(
    "a Hyperdrive connection that caches reads stops the deploy, by name",
    cached.text().includes('the database "shop" caches reads'),
  );
  await stop();

  await boot(config);
  const mailKey = await (await fetch(`${URL_}/mail-key`)).text();
  check(
    "the Worker has a config that only the app lists",
    mailKey === "known",
    mailKey,
  );

  // ── 200 requests, 25 at a time ───────────────────────────────────────
  const times: number[] = [];
  const statuses = new Map<number, number>();
  const ids = Array.from({ length: 200 }, (_, n) => `o${n}`);
  const begun = performance.now();
  await Promise.all(
    Array.from({ length: 25 }, async () => {
      for (let id = ids.pop(); id; id = ids.pop()) {
        const at = performance.now();
        const { status } = await post("orders/place", {
          id,
          email: `${Number(id.slice(1)) % 20 ? "a" : "flaky"}@b.c`,
        });
        times.push(performance.now() - at);
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
      }
    }),
  );
  times.sort((a, b) => a - b);
  check(
    "200 requests, 25 at a time, all answer 200",
    statuses.get(200) === 200,
    `${Math.round(performance.now() - begun)} ms in all, median ${Math.round(times[100]!)} ms, 95% ${Math.round(times[190]!)} ms, worst ${Math.round(times[199]!)} ms`,
  );
  const settled = await until(
    "every delivery settles",
    async () => !(await open()),
    60,
  );
  check(
    "every delivery settles",
    settled < Infinity,
    `${settled} ms after the last answer`,
  );
  const [receipts] = await shop`
    select count(*) filter (where receipt = 'attempt 1') as first,
           count(*) filter (where receipt = 'attempt 2') as second from shop_orders`;
  check(
    "a listener that fails once is retried",
    Number(receipts.first) === 190 && Number(receipts.second) === 10,
    receipts,
  );
  const again = await count(
    shop`select count(*) from (select key, attempt from shop_runs where name = 'send-receipt' group by 1, 2 having count(*) > 1) twice`,
  );
  check("no attempt ran twice", again === 0, again);
  const booked = await count(
    ledger`select count(*) from ledger_invoices where booked`,
  );
  check("listeners wrote to the other database", booked === 200, booked);

  // ── batches that overlap ─────────────────────────────────────────────
  const state = await Bun.file(
    join(import.meta.dir, ".alchemy/state/proof/local/ShopEvents.json"),
  ).text();
  const queue = /"queueName": *"([^"]*)"/.exec(state)![1]!;
  const flooding = async () =>
    (await (
      await post("orders/flood", { queue, batches: 8 })
    ).json()) as number;
  // The 200 orders again: 400 deliveries due at once, and nothing in the queue that says so.
  await shop`
    update brick_outbox set status = 'pending', attempts = 0, claimed_at = null,
      delivered_at = null, available_at = now()`;
  const batches = await flooding();
  await until("the flood settles", async () => !(await open()), 60);
  const [flooded] = await shop`
    select count(*) as runs, count(distinct key) as orders, max(events) as at_once
    from (select * from shop_runs where name = 'send-receipt' and attempt = 1 order by id desc limit 200) again`;
  check(
    "batches that overlap in one isolate share the work, and nothing runs twice",
    batches === 8 && flooded.at_once > 1 && Number(flooded.orders) === 200,
    { batches, ...flooded },
  );

  // ── storage ──────────────────────────────────────────────────────────
  const limited = [];
  for (let n = 0; n < 5; n++)
    limited.push((await fetch(`${URL_}/api/orders/limited`)).status);
  check(
    "a rate limit of 3 counts",
    limited.join() === "200,200,200,429,429",
    limited,
  );
  await Bun.sleep(5100);
  check(
    "and its window ends",
    (await fetch(`${URL_}/api/orders/limited`)).status === 200,
  );
  const hook = () => post("orders/paid", { id: "evt_1" });
  const hooks = await Promise.all(
    (await Promise.all([hook(), hook()])).map((r) => r.text()),
  );
  hooks.push(await (await hook()).text());
  check(
    "a webhook sent three times runs once",
    (await count(
      shop`select count(*) from shop_runs where name = 'webhook'`,
    )) === 1,
    hooks,
  );

  // ── files ────────────────────────────────────────────────────────────
  const receipt = async (body: object) =>
    (
      await post("orders/receipt", { megabytes: 0, inline: true, ...body })
    ).json() as Promise<any>;
  const text = await receipt({ id: "2024/a.txt", type: "text/plain" });
  const link = await fetch(text.url);
  check(
    "a signed link serves a file inline",
    (await link.text()) === "paid" &&
      link.headers.get("content-disposition")!.startsWith("inline"),
    link.headers.get("content-type")!,
  );
  const page = await receipt({ id: "x.html", type: "text/html" });
  check(
    "a page is only ever downloaded",
    (await fetch(page.url)).headers
      .get("content-disposition")!
      .startsWith("attachment"),
  );
  const forged = new URL(text.url);
  forged.pathname = forged.pathname.replace("a.txt", "b.txt");
  check("a changed link is refused", (await fetch(forged)).status === 403);
  const big = await receipt({
    id: "big",
    type: "application/zip",
    megabytes: 20,
  });
  check(
    "a stream of 20 MiB is stored in parts",
    big.size === 20 * 1024 * 1024 && big.read === big.size && big.last === 20,
  );
  const long = await receipt({
    id: "big",
    type: "application/zip",
    megabytes: 41,
  });
  const still = new Uint8Array(await (await fetch(big.url)).arrayBuffer());
  check(
    "a stream over maxBytes fails, and leaves the file that was there",
    long.status === 500 &&
      still.length === 20 * 1024 * 1024 &&
      still.at(-1) === 20,
    { status: long.status, kept: still.length },
  );
  check("a file that is not there reads as none", big.missing === true);

  // ── sockets ──────────────────────────────────────────────────────────
  const connect = async () => {
    const socket = new WebSocket(
      `${URL_.replace("http", "ws")}/api/orders/live`,
      "brick.v1",
    );
    const frames: any[] = [];
    socket.onmessage = ({ data }) => frames.push(JSON.parse(data as string));
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    const send = (event: string, data: unknown) =>
      socket.send(JSON.stringify({ event, data }));
    const got = (event: string) =>
      frames.filter((frame) => frame.event === event);
    return { socket, frames, send, got };
  };
  const said = ({ got }: Awaited<ReturnType<typeof connect>>, room: string) =>
    got("said")
      .filter((frame) => frame.room === room)
      .map((frame) => frame.data)
      .join("");
  const one = await connect();
  const two = await connect();
  one.send("$join", { room: "room:kept" });
  await until("a join is answered", async () =>
    one.got("$join").some(({ data }) => data.room === "room:kept"),
  );
  await post("orders/say", { text: "a b c d e f" });
  await until(
    "an emit from an action arrives",
    async () => two.got("said").length === 6 && one.got("said").length === 12,
  );
  check(
    "an emit from an action reaches every connection, in order",
    [one, two].every((c) => said(c, "room:all") === "abcdef"),
    [said(one, "room:all"), said(two, "room:all")],
  );
  one.send("count", "all");
  await until("a handler answers", async () => one.got("counted").length === 1);
  check(
    "a handler has the database, the config and the services",
    one.got("counted")[0]?.data === 200,
    one.got("counted")[0],
  );
  one.send("order", "from-socket");
  const receiptOf = async (id: string) =>
    (await shop`select receipt from shop_orders where id = ${id}`)[0]?.receipt;
  await until(
    "a socket's event is delivered",
    async () => (await receiptOf("from-socket")) === "attempt 1",
    10,
  );
  check(
    "an event that a socket records is delivered",
    (await receiptOf("from-socket")) === "attempt 1",
  );
  const last = one.got("said").filter(({ room }) => room === "room:kept")[2];
  const late = await connect();
  late.send("$join", { room: "room:kept", since: last.seq });
  await until("a replay arrives", async () => late.got("said").length >= 3, 5);
  check(
    "a room replays what a connection missed",
    said(late, "room:kept") === "def",
    late.frames,
  );
  one.send("leave", "room:all");
  await until("a kick arrives", async () => two.got("$left").length === 1, 5);
  await post("orders/say", { text: "g" });
  await Bun.sleep(500);
  check(
    "a kick takes the connections out of the room",
    two.got("said").length === 6,
    two.got("$left"),
  );
  for (const { socket } of [one, two, late]) socket.close();

  // ── schedules ────────────────────────────────────────────────────────
  const ticks = () =>
    shop`select key from shop_runs where name = 'tick' order by id` as Promise<
      { key: string }[]
    >;
  await until(
    "a cron fires by the clock",
    async () => (await ticks()).length > 0,
    70,
  );
  check(
    "a cron fires by the clock, on its minute",
    (await ticks()).every(({ key }) => key.endsWith(":00.000Z")),
    await ticks(),
  );
  const fire = (cron: string, time: string) =>
    fetch(
      `${URL_}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cron)}&time=${Date.parse(time)}`,
    );
  const berlin = "0 7,8 * * MON,TUE,WED,THU,FRI";
  const runs = () =>
    shop`select key, attempt from shop_runs where name = 'berlin' order by id` as Promise<
      any[]
    >;
  // Summer: 09:00 in Berlin is 07:00 UTC, and 08:00 UTC is nothing. Delivered three times.
  await Promise.all([
    fire(berlin, "2027-07-01T07:00:00Z"),
    fire(berlin, "2027-07-01T07:00:00Z"),
    fire(berlin, "2027-07-01T08:00:00Z"),
  ]);
  await fire(berlin, "2027-07-01T07:00:00Z");
  await until(
    "a failed schedule is retried by the queue",
    async () => (await runs()).length === 2,
    15,
  );
  await fire(berlin, "2027-12-01T07:00:00Z");
  await fire(berlin, "2027-12-01T08:00:00Z");
  await until(
    "the winter run is retried",
    async () => (await runs()).length === 4,
    15,
  );
  await Bun.sleep(1000);
  check(
    "a schedule in a zone with daylight saving runs once per due time, and a failed run is retried",
    JSON.stringify(await runs()) ===
      JSON.stringify([
        { key: "2027-07-01T07:00:00.000Z", attempt: 1 },
        { key: "2027-07-01T07:00:00.000Z", attempt: 2 },
        { key: "2027-12-01T08:00:00.000Z", attempt: 1 },
        { key: "2027-12-01T08:00:00.000Z", attempt: 2 },
      ]),
    await runs(),
  );

  // ── workflows ────────────────────────────────────────────────────────
  const stepsOf = async (name: string) =>
    (
      (await shop`select name from shop_runs where name like ${`${name}-%`} order by id`) as {
        name: string;
      }[]
    ).map((row) => row.name.slice(name.length + 1));
  await fire("0 0 1 1 *", "2028-01-01T00:00:00Z");
  await fire("0 0 1 1 *", "2028-01-01T00:00:00Z");
  await until(
    "a workflow schedule finishes",
    async () => (await stepsOf("yearly")).length === 2,
  );
  check(
    "a workflow schedule runs each step once",
    (await stepsOf("yearly")).join() === "first,second",
    await stepsOf("yearly"),
  );
  await post("orders/place", { id: "workflow", email: "workflow@b.c" });
  await until(
    "a workflow listener starts",
    async () => (await stepsOf("onboard")).length === 1,
  );

  // ── a process that dies in the middle ────────────────────────────────
  await post("orders/place", { id: "slow", email: "slow@b.c" });
  await until("the slow listener starts", async () =>
    Boolean(
      await count(shop`select count(*) from shop_runs where key = 'slow'`),
    ),
  );
  const workerd = below(dev!.child.pid).filter(({ command }) =>
    /workerd( |$)|\/workerd /.test(command),
  );
  check(
    "the runtime is found",
    workerd.length > 0,
    workerd.map(({ pid }) => pid),
  );
  for (const { pid } of workerd) process.kill(pid, "SIGKILL");
  const killed = Date.now();
  await Bun.sleep(3000);
  if (
    !(await fetch(URL_).then(
      () => true,
      () => false,
    ))
  ) {
    console.log(
      "     alchemy dev did not start its runtime again: starting it",
    );
    await stop();
    await boot(config);
  }
  await until("the delivery is taken over", async () => !(await open()), 60);
  const [slow] = await shop`select receipt from shop_orders where id = 'slow'`;
  check(
    "a delivery whose process died runs again, with no new event",
    slow.receipt === "attempt 2",
    `${slow.receipt}, ${Math.round((Date.now() - killed) / 1000)} s after the kill`,
  );

  await until(
    "the workflow goes on",
    async () => (await stepsOf("onboard")).length === 2,
    60,
  );
  check(
    "a workflow that slept while its process died goes on where it was",
    (await stepsOf("onboard")).join() === "first,second",
    await stepsOf("onboard"),
  );

  const errors = dev!
    .text()
    .split("\n")
    .filter((line) =>
      /different request|hung|not delivered|was not sent|could not/.test(line),
    );
  check(
    "nothing in the log about I/O of another event",
    errors.length === 0,
    errors.slice(0, 5),
  );
} finally {
  await stop();
  if (log) cpSync(log, join(import.meta.dir, ".alchemy/proof.log"));
  await shop.end();
  await ledger.end();
  rmSync(home, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} failed` : "\nall passed");
process.exit(failures.length ? 1 : 0);
