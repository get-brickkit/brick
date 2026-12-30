# Changelog

What changed in Brick, for the people who build on it. One version covers `@brickkit/core`, `@brickkit/cli`, `@brickkit/alchemy`, `@brickkit/files`, `@brickkit/schedules`, `@brickkit/sockets`, `@brickkit/telemetry`, `@brickkit/webhooks` and `@brickkit/workflows`. You can also read this at [brickkit.dev/changelog](https://www.brickkit.dev/changelog).

## Unreleased

**The dashboard found the switch for the last light.**

### 🌑 A dark mode that is really dark

The dark mode of the dashboard was a warm grey. Now it is almost black, like [brickkit.dev](https://www.brickkit.dev) and its neighbours. The light mode stays as it is. ([#453](https://github.com/get-brickkit/brick/pull/453) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🏎️ Long lists leave the building sooner

Brick checks everything an action answers, so a wrong value or a private column never gets out. It did that by walking your schema again for each value, like a guard who reads the whole rule book to every visitor. For a list of 50 posts, the guard took longer than you want to know.

Now Effect writes one function for each schema, and Brick checks with that. `brick build --compile` puts those functions into the executable, which gets 0.2 MB larger. A route that reads 50 posts and their authors from Postgres, on an Apple M4 that also runs the database and the load tool:

|                         | Requests a second, before | Now    |
| ----------------------- | ------------------------- | ------ |
| `bun app.ts`            | 8,156                     | 10,051 |
| `brick build --compile` | 8,135                     | 9,566  |

Routes with a small answer are as fast as before: there was not much to check. The same values are accepted and refused, with the same messages. One case differs. When a check of yours throws inside a `Schema.Union`, and another member takes the value, the answer is now that member and not a 500. ([#462](https://github.com/get-brickkit/brick/pull/462) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🎒 Leave the spans at home

Effect makes a tracing span for each middleware and handler of a request, also when nobody records it. You can now turn those off:

```ts
Brick.App({ services, unrecordedSpans: false });
```

A route that reads one post then takes 31.4 µs of CPU instead of 34.1, and 30.8 instead of 32.9 in an executable. With `telemetry()` of `@brickkit/telemetry`, a `dashboard`, or a `Tracer` in the `layer` or the host of your app, you get every span as before. Without them, `Effect.currentSpan` fails in a handler, a `Tracer` that a handler provides hears nothing, and a logged error no longer names the handlers it passed through. That is why you choose it, and not we. ([#462](https://github.com/get-brickkit/brick/pull/462) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📟 Your error tracker hears about the crashes at night too

`onError` told your tools about requests. A listener, a schedule, a background loop or a socket that crashed told the terminal, and the terminal was asleep. Now one line covers the whole app:

```ts
const Reports = Brick.reportFailures(({ error, where }) =>
  Sentry.captureException(error, { tags: { ...where } }),
);

export default Brick.App({ services, layer: Reports });
```

`where` says which place it was, such as the listener `send-receipt` on its second try. You get each failure once, and no 404s. No request, header or body goes along, and `Sensitive` values are taken out. When your tool is down, Brick logs that, and your app goes on. It works for Sentry, PostHog or a table of your own. [Errors](https://www.brickkit.dev/docs/errors#send-failures-to-your-own-tools) has the details.

A logger in your `layer` now gets every failure that Brick logs while your app runs, also those of requests, sockets and background loops, which went around it to the console. And three crashes that nobody heard of are told of now: a defect in your own workflow, a cleanup that crashes beside an error that was answered, and an answer that breaks after its call, such as a 409 with a `BigInt` in its details. ([#463](https://github.com/get-brickkit/brick/pull/463) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧳 The executable packs lighter

Your compiled server took Bun features along that it could not reach, like a suitcase full of ski boots for a week at the beach. Bun keeps whatever it cannot rule out, and a few lines in Brick and Effect left it unsure. The build now writes them so that Bun can tell. Your app answers as before.

You open the suitcase yourself, though: with the default settings, the file is as large as it was. With `build.bundle: true`, this change alone took a small app from 68.1 to 58.1 MB on Linux, where a bundle used to make the file larger, and from 53.9 to 51.2 MB on macOS. An app on Postgres went from 70.1 to 62.5 MB on Linux. An app that exports no traces gets smaller without a setting: see the telescope below. ([#464](https://github.com/get-brickkit/brick/pull/464) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧾 The build tells you what else can go

`brick build --compile` now lists the features of Bun that no file of your app or its dependencies names. It only tells you. To leave them out, copy the names:

```ts
build: {
  compile: true,
  trim: { remove: ["ffi", "image", "shell"] },
},
```

It names only features that save at least 0.1 MB each. For a small app, the whole list saves about 3 MB on Linux and 4 MB on macOS. The check reads text, so it cannot see everything: a removed feature that is used after all throws `ERR_FEATURE_REMOVED`. Test the executable after you add a name. ([#464](https://github.com/get-brickkit/brick/pull/464) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🏕️ Your host tells you before, not after

You added a nightly schedule and deployed to Vercel. The API answered, and the schedule never ran, because a function stops between requests. Nothing said so, then or later. Now you name the host:

```ts
export default defineConfig({ host: "vercel" });
```

`brick lint` and `brick build --host vercel` then say what would not run there and what to do: schedules, listeners, workflows, sockets, a SQLite file, a rate limit in `memory()`. `brick add` adds a note to a new schedule, workflow, listener or socket. An error stops the build. When a worker with `BRICK_ROLE=worker` runs on the same database, `background: "elsewhere"` says so, and a built app with listeners or schedules takes the role `api`. An app on a server that stays up hears nothing new. [What a host has to give](https://www.brickkit.dev/docs/hosts) has the list.

A `KeyValueDriver` of your own can set `shared: false` when each process has its own values, as `memory()` now does. ([#465](https://github.com/get-brickkit/brick/pull/465) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📦 Schedules got their own place

Every app carried the scheduler, also the app that had never wanted anything done at 3 in the morning. Schedules now live in `@brickkit/schedules`, and you install it when you have one.

```ts
// Before
export const schedules = Brick.scheduleTable("sqlite");
export const prune = reports.schedule({
  name: "prune",
  cron: "0 3 * * *",
  run,
});

// Now
import { schedule, scheduleTable } from "@brickkit/schedules";

export const schedules = scheduleTable("sqlite");
export const prune = schedule(reports, {
  name: "prune",
  cron: "0 3 * * *",
  run,
});
```

There is no alias: your app does not start until both calls have moved, and an old `service.schedule` tells you the new one. Your table, its rows, `app.events.schedules` and the dashboard did not move an inch. A script rewrites the calls for you, and [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21) shows how. ([#467](https://github.com/get-brickkit/brick/pull/467) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧵 Workflows followed the schedules out the door

Schedules got a place of their own, and the durable workflows saw the empty boxes. They now live in `@brickkit/workflows`, and you install it when you have one. `workflow: true` next to `run` becomes a `durable` around it:

```ts
// Before
orders.listener({
  name: "refund",
  on: orders.events.cancelled,
  workflow: true,
  run,
});
Brick.App({ services, layer: Brick.workflowEngine(database) });

// Now
import { durable, workflowEngine } from "@brickkit/workflows";

orders.listener({
  name: "refund",
  on: orders.events.cancelled,
  run: durable(run),
});
Brick.App({ services, layer: workflowEngine(database) });
```

There is no alias. `Activity`, `Workflow`, `DurableClock`, `DurableDeferred`, `WorkflowEngine` and the rest come from the new package, and `build.trim.remove` no longer takes `brick:workflows`. Your table, the workflow names, `app.workflowRuns()` and the dashboard stay as they were, and a run that is open when you upgrade finishes afterwards. [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21) has each old and new call. ([#469](https://github.com/get-brickkit/brick/pull/469) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🗄️ And the files took their cabinet

Not every app keeps files, and every app carried the cabinet. `Brick.Files` and `Brick.s3` now live in `@brickkit/files`, and you install it when you keep files. A service lists them in `uses`, next to everything else its handlers use:

```ts
// Before
export const receipts = Brick.Files("receipts", { driver: Brick.s3() });
const orders = Brick.Service("orders", { files: [receipts] });

// Now
import { files, s3 } from "@brickkit/files";

export const receipts = files("receipts", { driver: s3() });
const orders = Brick.Service("orders", { uses: [receipts] });
```

There is no alias. `Brick.Storage` now takes key-value drivers only, so a `Brick.Storage({ driver: s3() })` becomes `files(name, { driver: s3() })`, and `Brick.App({ files })` is gone. The name is no part of a key, so the new name finds the files that are there. Stored files, signed links and `/_brick/files` do not change. `UploadedFile`, `UploadedFiles` and `static` stay in `@brickkit/core`. [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21#files-are-in-brickkitfiles) has each old and new call. ([#470](https://github.com/get-brickkit/brick/pull/470) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🪝 Webhooks got their own front door

A stranger who rings at 4 in the morning with news about a payment deserves a door of their own. Webhooks now live in `@brickkit/webhooks`, and you install it when a provider calls your app. `service.webhook` becomes a function that takes the service, and the verifiers come with it:

```ts
// Before
billing.webhook({
  name: "stripe",
  verify: Brick.stripeSignature({ secret }),
  input,
  eventId,
  execute,
});

// Now
import { stripeSignature, webhook } from "@brickkit/webhooks";

webhook(billing, {
  name: "stripe",
  verify: stripeSignature({ secret }),
  input,
  eventId,
  execute,
});
```

There is no alias. Routes, statuses, OpenAPI and the dashboard stay as they were. So do the keys that remember handled events: a delivery that was handled before the upgrade is still known after it. [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21#webhooks-are-in-brickkitwebhooks) has each old and new call. ([#471](https://github.com/get-brickkit/brick/pull/471) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🔌 Sockets unplugged, politely

Most apps never keep a line open, so why carry the switchboard? Sockets now live in `@brickkit/sockets`, and you install it when something holds a connection open. `service.socket` and `service.rawSocket` become functions that take the service:

```ts
// Before
export const live = chat.socket({ name: "live", input, output, handlers });
Brick.App({ services, sockets: { broker: Brick.redisBroker() } });

// Now
import { redisBroker, socket } from "@brickkit/sockets";

export const live = socket(chat, { name: "live", input, output, handlers });
Brick.App({ services, sockets: { broker: redisBroker() } });
```

There is no alias. Your front end stays as it is: the client in `@brickkit/core/client`, the protocol, the close codes, the paths and the generated contract do not change. [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21#sockets-are-in-brickkitsockets) has each old and new call. ([#472](https://github.com/get-brickkit/brick/pull/472) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🔭 The telescope is sold separately

Your app sent its traces nowhere, and still carried everything it takes to send them. The exporter over OTLP now lives in `@brickkit/telemetry`, and you install it when you have a backend to look into.

```ts
// Before
Brick.App({ services, telemetry: { otlp: { url } } });

// Now
import { telemetry } from "@brickkit/telemetry";

Brick.App({ services, use: [telemetry({ otlp: { url } })] });
```

There is no alias. The `telemetry` option stops your app, whatever its value, and names the package. `telemetry: true` and `telemetry: false` are gone too: take them out. `brick dev` and the dashboard record spans and show them without the package. An app that had `true`, no `dashboard` and no export now records none, so its answers carry no `traceparent`, and an `x-trace-id` that Brick makes starts with `tr_`. `Brick.spanStore` stays empty there, and with `unrecordedSpans: false` too, `Effect.currentSpan` fails in a handler. For an app that exports, the headers, the span names, what is sent and the `OTEL_*` variables do not change.

One fix came along. In 0.21, an export without a name for your service made every request answer 500. Now it is sent as `unknown_service`.

A small app without the package, with one action, bundled with `Bun.build` and minified, went from 558 to 510 KB with this change. As an executable on macOS, it is 48.8 MB without the package and 54.5 MB with it. The exporter does not work on Cloudflare Workers yet. [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21#telemetry-is-in-brickkittelemetry) has the details. ([#473](https://github.com/get-brickkit/brick/pull/473) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🏡 Your page stops phoning its own house

A React page that renders on the same server as your actions called them over HTTP, like ringing your own doorbell to ask what is in the fridge. The server had to know its own address for that. Now the call stays in the process:

```tsx
const api = createRequestClient({ app, request, contract });
const orders = await api.orders.list();
```

The call has the user of the page's request, with your middleware and the same errors as everywhere else. When the browser leaves, open calls end. `onSetCookie` gets the cookies that an action sets, and `forward` says which headers go along: `cookie`, `authorization` and `traceparent` by default. It comes from `@brickkit/core/client` and works on Bun and Node. A page for the browser that does not use it does not carry it.

Make one client for each request and never share it, because it carries the user. A call in the process has no client address, so a `rateLimit` with `per: "ip"` does not count it.

[React without a framework](https://www.brickkit.dev/docs/client/react-without-a-framework) shows streaming, errors, state in the page and emails. The guides for TanStack Start use it too, and no longer need `APP_URL`. ([#476](https://github.com/get-brickkit/brick/pull/476) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📮 An upload that you gave up does not replace your file

On Bun, an upload to S3 that you gave up could still replace the file at that id. This happened when a `putStream` was interrupted, by a timeout or by a client that left, after the stream had been read to its end: the effect ended with the interruption, and the new file was there. Against an S3 that did not answer, the effect did not end at all. Bun's own S3 client does not stop when it is told to. Node was not affected.

`@brickkit/files` now has one S3 client for Bun and Node, and it stops. The old file stays, and the effect ends after the upload is given up, so Brick aborts a failed upload before you hear of it. `put` stops in the same way. R2 on Cloudflare cannot stop a `put` that it has begun, nor can a driver of your own that does nothing with the new `signal`: there an interrupted `put` now waits until the write is done, and the new file is stored. One case is left, and it is S3's: when S3 already had the whole upload, the new file can be there. [Files and storage](https://www.brickkit.dev/docs/files-and-storage#the-last-moment-of-an-upload-to-s3) has the details.

More works on Bun now: a long `download` name, and a key of 1,024 bytes. On both, `get` fails for a bucket that does not exist, where it said that there was no such file, and reads files when the clock of your server is up to 15 minutes slow. When S3 stored a large upload and its answer got lost, you no longer hear that it failed. A file on disk that gets longer or shorter while `put` sends it is an error, and the old file stays. Your settings, variables, files and links work as before, but for the list under "Before you upgrade".

Uploads to S3 need more memory on Bun, as Bun's client copied less. One stream of 300 MB takes the app to 156 MB at its peak, from 104. Six uploads of about 100 MB at once take it to between 440 and 690 MB, from about 250. The times are about the same. On Node 24, 1,000 small streams, 20 at a time, peak at 305 MB instead of 670. We tested it on MinIO, and not on AWS S3 itself. ([#477](https://github.com/get-brickkit/brick/pull/477) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🚪 Node can answer the door

You wrote `app.listen(4000)`, started it with `node`, and got `Bun is not defined`. Now the same app serves on Node 22.19 or newer, with its sockets. Add one package:

```sh
npm install @effect/platform-node
```

```ts
// The same file on Bun and on Node.
app.listen(Number(process.env.PORT ?? 4000));
```

A host that takes a `node:http` server gets one from `createServer(app)` of `@brickkit/core/node`. On Bun, `listen` still uses `Bun.serve`. On Node an answer that is there at once goes out with its length and a stream goes out as it comes, and the few places where the two differ are on the docs page.

What is not there yet: SQLite, `redis()`, `redisBroker()`, `static` and the `brick` command, so no `brick dev` or `brick build` on Node. Use Bun for those. A taken port is also reported later on Node: `app.start()` rejects and the process exits with code 1. [Serve on Node](https://www.brickkit.dev/docs/node) has the list. ([#478](https://github.com/get-brickkit/brick/pull/478) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

**If your app has a schedule, a workflow, a webhook or a socket, keeps files, or has a `telemetry` option,** move to the new packages:

1. Run `bun add @brickkit/core`, and add the package of each thing that your app has:

   | Your app has             | Add                   |
   | ------------------------ | --------------------- |
   | a schedule               | `@brickkit/schedules` |
   | a workflow               | `@brickkit/workflows` |
   | files                    | `@brickkit/files`     |
   | a webhook                | `@brickkit/webhooks`  |
   | a socket or a raw socket | `@brickkit/sockets`   |
   | `telemetry: { otlp }`    | `@brickkit/telemetry` |

2. Run the codemod once, as [Upgrade from 0.21](https://www.brickkit.dev/docs/upgrade-from-0-21#run-the-codemod) shows. It rewrites the calls and the imports, and prints what it leaves to you. Give each `Brick.Storage` of files a name by hand.
3. Take `telemetry: true` and `telemetry: false` out, if the codemod did not. If something reads `traceparent` or the trace id of an app that had `true` and no `dashboard`, read [what changes](https://www.brickkit.dev/docs/upgrade-from-0-21#what-to-do-with-true-and-false) first.
4. Upgrade all `@brickkit` packages together, to the same version.

If only an endpoint or a background loop uses some files, put them in the `uses` of a service too.

There is no migration to run. `brick add schedule`, `brick add workflow`, `brick add webhook` and `brick add socket` now need their package in your `package.json`. If `build.trim.remove` in your `brick.config.ts` names `brick:workflows`, `brick:files`, `brick:webhooks` or `brick:sockets`, take the name out, or a build of an executable stops.

**If your app keeps files in S3,** there is nothing to move. Look here if one of these is yours:

- On Bun, a text or JSON file is now stored with the type that `put` returns, such as `text/plain`. Bun's client added `;charset=utf-8`. This matters only when something else reads your bucket.
- On Bun, the `S3_*` and `AWS_*` variables are now read at the first call, and not when the process starts. Do not delete them from `process.env` before that.
- On Bun, an `endpoint` with a scheme other than `http://` or `https://` is now an error.
- On Bun, a space or a line break in `region`, `accessKeyId` or `sessionToken` is now an error that names the setting. Trim the value, such as `S3_REGION`.
- On Bun, a `put` of a file on disk fails when the file gets longer or shorter meanwhile, such as a log that your app still writes to. Copy it first.
- On Bun, the code in the message of a `StorageError` can be another one, such as `ECONNREFUSED` for `ConnectionRefused` and `HTTP_403` for `UnknownError`. This matters only when something reads that text.
- On Node, an `S3_*` variable that is set but empty now counts, as on Bun: the `AWS_*` one is not used in its place. Unset it to use that.
- On Node, a backslash in `prefix` now counts as `/`, and `s3://` in front of it is left out, as on Bun. Files that Node stored with such a prefix are under the old key: move them.

**If your app runs on Vercel** and `brick build` named no host for it, such as one mounted through `app.fetch`, it now warns once at the start when it has listeners or schedules. Run a worker with `BRICK_ROLE=worker` on its database, and set `BRICK_ROLE=api` on Vercel. `brick lint` needs no change until you set `host`.

**If your `layer` has a logger of its own,** failures now go to it and no longer to the console as well. Does an alert read stderr for them? Then point it at your logger, or add yours beside Brick's with `Logger.layer([mine], { mergeWithExisting: true })`.

Without one, everything is printed where it was. If something reads your logs by their exact text, look at these lines again:

- The lines that start with `[Brick events]`, `[Brick schedules]` and `[Brick] Workflow` have `[ERROR]` or `[WARN]` in front, as the others do.
- A crash in a raw socket is logged as `[Brick socket <service>.<name>] <callback>` with the error, and no longer as an object.
- When a listener, a schedule or a socket fails because an action that it ran has failed, the cause is in the line of the action. The second line only names the listener.
- New lines start with `[Brick] Workflow '<name>' failed` and `[Brick] A response could not be sent`.
- `MinimumLogLevel` now counts for the lines about events, schedules and workflows too, with any logger, and for all failures with one of your own.
- A 5xx error that your code keeps in a constant and fails with again is logged each time, and not only the first time.
- The line of a failed `onError` or `onResponse` hook has no `{}` in it.

### Thank you

Code and the idea: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.21.0 (2026-12-28)

**The slowest listener in the queue no longer decides when everybody else gets their coffee.**

### 🐢 A long queue for one listener is no longer everyone's queue

0.20.0 taught a listener to wait for its `rateLimit`. The others were served meanwhile, but to find their events, each claim first read the whole backlog of the one that waits. It was like looking for your friend by greeting everybody in line, again for each batch. A listener at its `concurrency` had the same effect.

Now the outbox has one more index, and a claim steps over that backlog. With 100,000 waiting rows of a listener at its limit, on a laptop:

|          | One claim, before | Now     | Events of 20 other listeners, before | Now             |
| -------- | ----------------- | ------- | ------------------------------------ | --------------- |
| Postgres | 9.2 ms            | 0.65 ms | 3,900 a second                       | 17,000 a second |
| SQLite   | 10 ms             | 0.13 ms | 3,900 a second                       | 23,000 a second |

The order of the events, their retries and the limits stay as they were. The index has a price when thousands of events are recorded at once. On SQLite, 5,000 waiting deliveries for 20 listeners now leave at 20,000 a second, where it was 25,600. On Postgres, that burst is as fast as before, unless another listener is at its limit: then it is 20,000, where it was 24,000. Events that come one at a time are as fast as before on both. ([#444](https://github.com/get-brickkit/brick/pull/444) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported it in [#435](https://github.com/get-brickkit/brick/issues/435))

### 🔎 `generate` names each copy from Brick 0.16 that fills a new column with its own name

A SQLite migration that Brick 0.16 wrote can rebuild a table and also add or rename a column. Then each row that is already there gets the name of the column as a text, and a renamed column loses its old values. Until now you read about it only in the log of `brick db migrate`, when the values were already written.

Now `brick db generate` tells you when it moves the folder of 0.16 into the new layout. It names each file, table and column:

```text
main (sqlite): check these copies. The snapshot before each one does not have the columns it names:
  drizzle/main/20260101000001_migration/migration.sql copies "heading" to notes
```

It prints this once and changes no SQL. `migrate` still runs such a copy as it is, with the same warning, because Brick cannot know whether your own SQL repairs the rows. [The docs](https://www.brickkit.dev/docs/cli/db#a-sqlite-migration-from-016-that-rebuilds-a-table-and-adds-a-column) show how to correct the `SELECT`, and how to look for wrong values where it already ran. ([#443](https://github.com/get-brickkit/brick/pull/443) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported it in [#434](https://github.com/get-brickkit/brick/issues/434))

### Before you upgrade

- **Run `brick db generate` and `brick db migrate`** to add the index `brick_outbox_waiting`. The migration holds one `CREATE INDEX` for each outbox table and changes no column or row. Without it, your events are delivered as before, at the old speed, so you can also do it later. A running app finds the new index within a minute.
- **On Postgres, creating the index blocks writes to the outbox** until it is done, and so the actions that emit events. That took 21 ms with 100,000 rows and about half a second with a million. Delivered rows count too, and they stay for a day by default. If your outbox is large, create the index by hand first with `CREATE INDEX CONCURRENTLY`, and change the migration to `CREATE INDEX IF NOT EXISTS`. If the build by hand fails, drop the index and build it again before you migrate: Postgres keeps the broken one, the migration then skips it, and the claims stay slow.
- **If you have a SQLite folder with `meta/_journal.json`,** run `brick db generate` with the new version before you deploy it, and read what it prints. Correct each copy that a database you keep has not run yet. Where it already ran, check the rows.
- **If the folder was moved before,** `generate` does not name the copies. Look at each `migration.sql` that makes a table named `__new_...`, as [the docs](https://www.brickkit.dev/docs/cli/db#a-sqlite-migration-from-016-that-rebuilds-a-table-and-adds-a-column) show.

### Thank you

Code and the report: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.20.1 (2026-12-27)

**One fix, and it is about your data, so no jokes in this one.**

### 🗃️ A merged migrations folder from Brick 0.16 keeps its columns on SQLite

This fixes the first of the two [known problems of 0.20.0](https://www.brickkit.dev/changelog). The second one, a new or renamed column in the same migration, is still there ([#434](https://github.com/get-brickkit/brick/issues/434)): `migrate` now logs a warning that names the file and the columns.

If your migrations still have a `meta/_journal.json`, or `brick db generate` moved them from one, a merge of two git branches could lose data on SQLite. When one branch added a column and the other rebuilt the same table, `brick db migrate` could drop the column with its values and report success. 0.19.0 fixed this only for folders that Brick 0.17 or later wrote, so 0.20.0 still has the bug for the others.

Now `migrate` and `migrateDatabase` read the snapshots of 0.16 too. The column stays with its values, and a column that a migration drops on purpose still goes.

When no snapshot says which of the two it is, and the column has values, the migrations stop, change nothing, and tell you what to do. This happens when a snapshot is missing, or when two entries of the journal have the same number. `brick db generate` also moves nothing in a folder with one number twice, where it used to stop with half of the files moved. And an index that you create again by hand after a rebuild no longer fails with `already exists`. [The docs](https://www.brickkit.dev/docs/cli/db#folders-from-brick-016-keep-working) say how to resolve the conflict in the journal.

A column that is already gone comes back only from a backup. ([#433](https://github.com/get-brickkit/brick/pull/433) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported it in [#417](https://github.com/get-brickkit/brick/issues/417))

### Before you upgrade

- Upgrade `@brickkit/core` and `@brickkit/cli` together.
- **Deploy the snapshots with the SQL**: the `snapshot.json` files, or `meta/` in a folder of Brick 0.16. Without them, a SQLite migration can stop and ask for them.
- **If a SQLite migration from Brick 0.16 that rebuilds a table and adds or renames a column is still to run,** correct its `SELECT` first, as [the docs](https://www.brickkit.dev/docs/cli/db#a-sqlite-migration-from-016-that-rebuilds-a-table-and-adds-a-column) show.

### Thank you

Code and the report: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.20.0 (2026-12-27)

**Your listeners learned to stand in line, and your executable learned to pack. The first entry is about old SQLite migrations and your data, so read it before the jokes start.**

### ⚠️ Known problem: SQLite migrations that Brick 0.16 wrote

This is about SQLite folders whose migrations Brick 0.16 or older wrote, also when `brick db generate` moved them since. Such a migration can change a table by building it again: its SQL makes a table named `__new_...` and copies the rows. Two bugs can then lose or change values while `brick db migrate` reports success. Both are old, and neither is fixed in this version. 0.20.1 fixes the first.

- **A merge of two git branches.** One branch added a column, and the other built the same table again. The column can be dropped with its values ([#417](https://github.com/get-brickkit/brick/issues/417)).
- **A new or renamed column in the same migration.** Each row that is already there gets the name of the new column as its value, and the default is ignored. After a rename, the old values are lost ([#434](https://github.com/get-brickkit/brick/issues/434)).

If such migrations are still to run on a database that you keep, back it up and run them on a copy first. Compare the columns and some rows before and after. For a merged folder, the first issue also has steps that keep the column. Postgres and the migrations of Brick 0.17 and later do not have these two bugs.

### 🚦 A backlog that knows the speed limit

Since 0.19.0 a backlog leaves at full speed, also when the service on the other end takes five calls and then slams the door. `concurrency` did not help: it limits how many calls run at once, not how many start. Now the listener can say it:

```ts
crm.listener({
  name: "send-to-crm",
  on: "user.create",
  rateLimit: { max: 5, windowMs: 2_000 },
  run: ({ payload }) => sendToCrm(payload),
});
```

The other deliveries wait in line. Waiting uses no attempt. The limit counts in the app's or the service's `storage`: across all your servers with `redis()`, per process with `memory()`. An app without a storage does not start with this option, and the error says what to add.

Retries also stopped arriving as a group. Each one now waits its delay and a random part of up to half of it on top. With 100 events and a service that takes 5 calls in 2 seconds, 40 were delivered and 60 were dead before. Now all 100 are delivered, also without `rateLimit`. With it, that takes about 40 seconds and 100 to 105 calls, not 660. See [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners#limit-how-many-deliveries-start). ([#432](https://github.com/get-brickkit/brick/pull/432) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported it in [#422](https://github.com/get-brickkit/brick/issues/422))

### 🧳 Your executable packs lighter

`brick build --compile` packed like a nervous traveller. A few lines in Brick held on to the whole of Bun, so the compiler took every API along, just in case.

They hold on to what they need now, and you change nothing. The three example apps went from about 59 MB to about 57 MB, 3.2% to 3.3% less, measured on an Apple M-series Mac. An app that already names the Bun APIs to leave out in `build.trim.remove` had this saving before: Wakebird stayed the same.

Want it smaller? There is a switch:

```ts title="brick.config.ts"
export default defineConfig({
  build: { compile: true, bundle: true },
});
```

`build.bundle` bundles the app before it is compiled, so functions that nothing calls are never packed. The examples end up 4.4% to 4.9% smaller than before, and Wakebird 4.5%. It is off by default, because it moves things: `import.meta.url` is then the URL of the bundle, stack traces name lines of `server.js`, an `import()` of a computed name such as `import("./jobs/" + name)` no longer finds its module, and the build refuses an app with a production dashboard or an imported page, style sheet or image. The build warns when it sees such an `import()` in your own files. [The docs](https://www.brickkit.dev/docs/cli/build#compile-one-bundle) list what to check.

The build now also tells you which parts of Brick your app did not use while it loaded. Name one in `build.trim.remove`, such as `brick:telemetry`, and it stays out. All of them together are about half a megabyte, so this is for people who weigh their toothbrush. **Name only what the app never uses:** if production turns that part on, the app does not start, or the request that needs it fails.

`build.plugins` gives the compiled build your own Bun plugins, and `build.order` lays the executable out by a recorded start. ([#383](https://github.com/get-brickkit/brick/pull/383) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧩 The dashboard's UI SDK caught up by six betas

The [dashboard](https://www.brickkit.dev/docs/dashboard) shipped `@ui-sdk/web` beta.20 while UI SDK kept counting. It now ships beta.26. If you wrote a [dashboard extension](https://www.brickkit.dev/docs/dashboard/build-an-extension) that imports UI SDK, move your types to the same number, or `tsc` may argue with a page that is already right:

```sh
bun add -d @ui-sdk/web@0.1.0-beta.26 @ui-sdk/core@0.1.0-beta.26
```

One key works differently: in a Segmented Control inside a Toolbar, the arrow keys now only move focus, and Space or Enter picks the item. If you do not import UI SDK yourself, there is nothing to do. ([#427](https://github.com/get-brickkit/brick/pull/427) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📦 A release is announced when you can install it

The GitHub release of 0.19.0 was out about 7 minutes before npm had the CLI for everybody. The party had started and the cake was still in the oven: `bunx @brickkit/cli new` answered with a 404. Now the release waits until npm serves the tarball of every package, and only then come the tag and the GitHub release. In the minutes before that, npm can still list a new version that it does not serve yet. ([#425](https://github.com/get-brickkit/brick/pull/425) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported it in [#421](https://github.com/get-brickkit/brick/issues/421))

### Before you upgrade

- Upgrade `@brickkit/core` and `@brickkit/cli` together.
- **If you use SQLite and your migrations go back to Brick 0.16,** read the known problem above before the next `brick db migrate`.
- A retry of a listener can come up to half of its delay later than before. A test that moves a fake clock by exactly the delay must move it by 1.5 times the delay: `TestClock.adjust("1500 millis")` for the first retry, not `"1 second"`.
- If you wrote a dashboard extension that imports UI SDK, move `@ui-sdk/web` and `@ui-sdk/core` to `0.1.0-beta.26`.

### Thank you

Code and bug reports: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.19.0 (2026-12-25)

**Your front end moved in with your API. They share a port now, and it is going well. This version also closes two security holes, so read the first two entries before the fun ones.**

### 🔒 An access check in the wrong place stops the app

A record action and a command take `guard` beside `access`. Brick 0.18.4 and older ignored a `guard` that was inside `access`, so the action ran for every caller that the middleware and `scope` let through. `tsc` did not report it when `access` was a variable. Up to 0.16, the option was called `authorize`, and the same happened. See the advisory: [GHSA-7gvf-7vmh-gq7r](https://github.com/get-brickkit/brick/security/advisories/GHSA-7gvf-7vmh-gq7r), severity high.

Declaring such an action now throws. The error names the action and says what to write:

```ts
// Before: the guard never ran
note.command("archive", { access: { scope, guard }, decide });
// After
note.command("archive", { access: { scope }, guard, decide });
```

The same check covers the other places where Brick ignored an access option:

- `guard`, `authorize`, `access`, `scope`, `middleware` and `rateLimit` stop the app at the definition when that kind of definition does not read them. Examples are a `scope` beside the `access` of `crud()`, a `delete` inside it, a `rateLimit` on a socket, and a `guard` on `static`.
- An option that a class or a prototype holds stops the app where Brick would lose it. This covers `guard`, `rateLimit`, `dashboard`, `output` and `checkInput` on a resource's action and a plugin's action, `input` on a plugin's action, `input` and `rateLimit` on a webhook, the `hooks` of `crud()`, and a route switched off with `false`.
- `public: true` in a place that does not read it is a warning, because it opens nothing. `public: false` on an endpoint without `middleware` stops the app, because anyone may call that endpoint.
- `tsc` reports an unknown key inside the `access` of `crud()`, such as `write`.

Tools and the actions of a plugin now accept `rateLimit`, `audit` and `reveal` in their types. ([#418](https://github.com/get-brickkit/brick/pull/418) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🔒 `Sensitive` fields leaked, and now they do not

In 0.18.4 and older, a field marked `Sensitive` could be sent to the caller or written to logs and traces. See the advisory: [GHSA-rqg2-xq4x-gqf8](https://github.com/get-brickkit/brick/security/advisories/GHSA-rqg2-xq4x-gqf8), severity high.

**In the answer of an action, and in the result of an MCP tool.** The marked value was sent although `reveal` did not allow it when the mark was:

- inside a `ReadonlyMap`, `ReadonlySet`, `HashMap`, `HashSet`, `Chunk`, `Option`, `Result` or `Exit`, at any depth;
- on the key of a `Schema.Record`;
- on a field that the schema renames with `Schema.encodeKeys`;
- on a field that your own `Schema.decodeTo` renames, also when both sides have the mark;
- inside `Schema.fromJsonString`;
- on only one side of `Schema.decodeTo`.

This includes the answers of record actions and commands. Marked fields in structs, arrays, tuples, unions, classes and the values of a record were removed correctly.

**In logs, error answers and traces:**

- A marked input was not replaced with `[REDACTED]` when it was, or decoded to, a `Map`, a `Set`, a `Redacted`, a `URL`, bytes or the key of a record. It then stood in your log lines, in traces, and in the message or `details` of an error. The error answer went to the caller.
- A mark inside a `Map`, or on only one side of `Schema.decodeTo`, did not hide the input in logs. A marked value in a log annotation, or in an error that `execute` throws, could reach the logs too.
- A marked input could stand in a trace, also when it was a plain string.
- When a schema refused a value inside `execute`, or in the payload of an event, the log line of Brick printed the value. This happened without a mark too, because Brick cannot know which value is a secret there.

**On sockets**, a mark did nothing: the value was sent and logged as it is.

Now marked values are removed or replaced in all of these places. The log lines that Brick writes name the field and what was wrong, and leave the value out. A line of your own, such as `Effect.logError("bad", error)`, still prints what you give it. ([#418](https://github.com/get-brickkit/brick/pull/418) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🏠 Brick serves your front end

Serving a built site used to take three routes (`/`, `/:page`, `/:page/*`) and a file handler with your own check for `../`. An endpoint on `/*` was no way out either: the app refused to start, because Brick's own 404 was sitting there.

Now it is one option:

```ts
export default Brick.App({
  services: [orders],
  static: { dir: "./web/dist", spa: true, immutable: "assets" },
});
```

You get `ETag` and 304 answers, `.br` and `.gz` files when they lie beside the original, and `index.html` for the pages of a single-page app. A missing script still answers 404, and not a cheerful page of HTML. Dotfiles are never served. An endpoint on `/*` works too, and answers what no other route does. Pick one of the two: `static` and a `GET /*` endpoint together stop the app at startup. [The guide](https://www.brickkit.dev/docs/guides/serve-a-front-end) has the rest. ([#354](https://github.com/get-brickkit/brick/pull/354) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🟢 Files work on Node

Mount a Brick app in TanStack Start, Vite or Nitro, and it often runs on Node. There, every file call answered `Bun is not defined`. Correct, and no help at all.

`s3()` and local file storage now work on Node 22 or later, with the same options and the same signed links. Some parts still need Bun: SQLite, `redis()`, `redisBroker()`, the `static` option, and `app.listen()` with sockets. ([#346](https://github.com/get-brickkit/brick/pull/346) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🚿 Big uploads can stream

`putStream` promised to keep a large file out of memory. The raw endpoint in front of it had already read the whole file into memory, so there was not much left to promise. Now you can tell the endpoint to leave the body alone:

```ts
endpoints: [
  {
    method: "POST",
    path: "/upload",
    streamBody: true,
    handler: ({ request }) => saveUpload(request),
  },
];
```

Your handler starts at once and reads `request.body` as it arrives. A 1 GiB upload to local storage peaked at 119 MB of memory, and at 3.3 GB without the option. Cap the size yourself, with `maxBytes` of `putStream`: `streamBody` and `maxBodyBytes` together stop the app at startup. `app.listen` still refuses a body over 128 MiB. ([#391](https://github.com/get-brickkit/brick/pull/391) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#361](https://github.com/get-brickkit/brick/issues/361))

### 🔐 Middleware on raw endpoints

A raw endpoint ran no middleware, so each handler looked up the session by hand. Now it takes the same list as a service:

```ts
endpoints: [
  {
    method: "GET",
    path: "/export.csv",
    middleware: [Authenticated],
    handler: function* () {
      const actor = yield* Actor;
      return yield* exportFor(actor.id);
    },
  },
];
```

It runs before the body is read. An endpoint without `middleware` works as before, and does not borrow the middleware of its service. ([#344](https://github.com/get-brickkit/brick/pull/344) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🤝 One database for you and your promise libraries

Better Auth awaits its queries, and a Brick database answers with Effects. So an app with both on Postgres opened a second connection pool, and the two never shared a transaction.

`Brick.PromiseDatabase(database)` gives you the same Drizzle database with promises, on the connections that are already open. It works on Postgres and SQLite, and inside `runInTransaction` it joins the transaction. [Add Better Auth](https://www.brickkit.dev/docs/guides/add-better-auth) uses it. ([#355](https://github.com/get-brickkit/brick/pull/355) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🚪 A refused socket finds out that it was refused

When your server refused a socket, the browser saw "connection failed", and the typed client tried again. And again. `ready` never settled, so your UI never learned that somebody just had to sign in.

Now `ready` rejects with a `BrickSocketError` that has a `code`, such as `UNAUTHORIZED`, and the client stops. If you pass a `token` function, the client asks it for a fresh token first. This needs the new client and the new server. Older clients behave as they did. ([#349](https://github.com/get-brickkit/brick/pull/349) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#335](https://github.com/get-brickkit/brick/issues/335))

### 🏁 Commands that know when to leave

`brick lint` printed "No lint problems" and then stayed, like the last guest at a party, whenever your app held a timer or a connection pool. `gen`, `db` and `info` did the same. Now every command that finishes also exits.

Two more from the same visit:

- `brick db generate` on Postgres reads the snapshots that drizzle-kit's own CLI writes. It used to crash on them.
- When Brick makes the folder for local file storage, it adds a `.gitignore`, so the uploads stay out of your commits. A folder that you made yourself still needs its own.

([#345](https://github.com/get-brickkit/brick/pull/345) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#336](https://github.com/get-brickkit/brick/issues/336))

### 🚚 A backlog leaves at full speed

A process delivered about 50 waiting events a second, however fast your listener was. It took a batch, and then it took a break. Now a free slot takes the next event at once. With 3,000 events waiting on Postgres and a listener that does nothing, one process went from 60 a second to about 12,000. ([#384](https://github.com/get-brickkit/brick/pull/384) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧭 Types that tell you sooner

- **CRUD hooks are typed.** `tx` was `any`, and one query in `beforeCreate` gave you a compile error in a test file far away. Now `tx`, `data`, `row` and `id` come from your table. ([#350](https://github.com/get-brickkit/brick/pull/350) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- **A guard that returns a value does not compile.** `guard: () => Effect.succeed(false)` looked fine and then answered 500 to every call. A guard fails to refuse, and returns nothing to agree. ([#353](https://github.com/get-brickkit/brick/pull/353) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- **`brick/naming` learned more verbs**, such as `analyze` and `deactivate`. Add your own with `lint.verbs`. App-wide lint rules now leave your test folders alone. ([#353](https://github.com/get-brickkit/brick/pull/353) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#332](https://github.com/get-brickkit/brick/issues/332))
- **`TestApp` gives you `events`**, so a test can call `events.drain()` without a detour. ([#350](https://github.com/get-brickkit/brick/pull/350) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📦 Bundlers stop asking for a database you do not use

A Postgres app did not bundle with Vite or `bun build` unless you installed the SQLite driver too, and the other way round. Now you install only the driver you use. ([#356](https://github.com/get-brickkit/brick/pull/356) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

An app with no database also stops carrying both SQL dialects: a one-action app goes from 659 KB to 563 KB minified. And if two copies of `@brickkit/core` end up in one app, it says so at startup and names the services involved. ([#343](https://github.com/get-brickkit/brick/pull/343) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📣 Emit first, listen later

An action that emitted an event answered 500 until somebody listened. Now an app with no listener checks the event, records nothing and carries on. The database still needs its `outboxTable()`. An app with the role `api` still fails the emit on purpose, because the listener may live in another process, and the event would be lost. ([#385](https://github.com/get-brickkit/brick/pull/385) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#339](https://github.com/get-brickkit/brick/issues/339))

### 🕳️ An event that falls into a hole says so

You split your app into an API process and a worker, and imported a listener in the worker only. The API process then dropped the event, because Brick records an event only for the listeners that the emitting process knows. Nobody heard about it, least of all you.

Now a process that leaves delivery to another one (the role `api`, or `events: { dispatch: false }`) logs a warning the first time it drops an event that you emit, and says what to import where. If nothing listens to the event anywhere, nothing is lost. An app that delivers its own events stays quiet, and so do CRUD events. ([#410](https://github.com/get-brickkit/brick/pull/410) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🛑 An app that cannot start says why, and says it early

- A missing variable now stops the app before your migrations run. It used to change your database schema first, and then refuse to start.
- A missing migrations folder has an error that names the folder and where Brick looked. It used to be a bare `ENOENT`.
- An action with a `per: "ip"` limit warns in the log when a request has no client address. Such a request is not limited, as before. Set `clientIp` on the app to limit it.

([#392](https://github.com/get-brickkit/brick/pull/392) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#365](https://github.com/get-brickkit/brick/issues/365), [#366](https://github.com/get-brickkit/brick/issues/366) and [#367](https://github.com/get-brickkit/brick/issues/367))

### 🔀 Two branches, two migrations, no echo

You added a column on one branch, and a colleague changed the schema on another. After the merge, `brick db generate` wrote your column a second time, as if you had not been clear enough the first time.

Now it reads the migrations of both branches. If their changes have nothing to do with each other, the next migration holds only what is new. If they touch, for example in the same table, `generate` stops, writes nothing, and tells you how to go on. Often that is `brick db generate --merge`, which writes one migration that follows both branches. [The db page](https://www.brickkit.dev/docs/cli/db) has the steps. ([#394](https://github.com/get-brickkit/brick/pull/394) and [#416](https://github.com/get-brickkit/brick/pull/416) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#340](https://github.com/get-brickkit/brick/issues/340))

### 🛟 A SQLite migration no longer drops a column that it never saw

Drizzle Kit makes some SQLite changes, such as dropping `NOT NULL`, by rebuilding the table. The rebuild copies the columns that its own git branch knew. If you merged it with a branch that added a column, `brick db migrate` and `migrateDatabase` could drop that column with all its values, and report success. Version 0.18.4 does this.

Now the rebuild keeps it. Brick reads the table at the moment the rebuild runs, and copies every column that the rebuild did not know, with its values and its index. A column that the rebuild drops on purpose still goes. Brick tells the two apart by the `snapshot.json` files beside your migrations, so deploy them too. If two branches contradict each other, for example both add or both drop the same column, the migration can still fail, and then it changes nothing. [Migrations](https://www.brickkit.dev/docs/migrations#each-migration-runs-once-per-database) has the details. ([#416](https://github.com/get-brickkit/brick/pull/416) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#413](https://github.com/get-brickkit/brick/issues/413))

### 🧷 `brick db push` leaves other apps alone

On Postgres, `push` could drop things that were not yours: an enum or a sequence of another app in a schema that it reads, without asking, or another app's table with the name of one of yours in a different schema. Now it touches only the tables of your app and the enums that they use.

Three more fixes for apps with a `pgSchema`:

- `push` failed with `type "status" already exists` when your tables were in one schema and their enum was in another. Now it finds the enum.
- `brick db generate` and `syncSchema` create a schema that holds only an enum. `generate` also creates both of two enums that share a name in different schemas.
- `ensureResourceIndexes` puts the indexes on your table, and not on a table of the same name in `public`.

([#404](https://github.com/get-brickkit/brick/pull/404) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#402](https://github.com/get-brickkit/brick/issues/402))

### 🐘 `brick new --db postgres` starts its Postgres

The `docker-compose.yml` that it wrote mounted the volume where the Postgres 19 image does not allow it, so the container stopped at once. New apps get the right path. For an app that you already made, see "Before you upgrade". ([#395](https://github.com/get-brickkit/brick/pull/395) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#398](https://github.com/get-brickkit/brick/issues/398))

### 🧹 `brick lint` and `brick add` look twice

- Your web app can import text, images, fonts and media from the rest of the project with `?raw` or `?url`, such as `../CHANGELOG.md?raw`. Code, `.json` and `.env` files are still errors.
- A service can be called `tests`. `brick lint` took its folder for a folder of tests, and skipped it.
- `brick add schedule` and `brick add listener` find a database in a shared file such as `src/database.ts`, when your app imports it.

([#389](https://github.com/get-brickkit/brick/pull/389) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#337](https://github.com/get-brickkit/brick/issues/337), [#357](https://github.com/get-brickkit/brick/issues/357) and [#364](https://github.com/get-brickkit/brick/issues/364))

### 💬 Errors that finish their sentence

`iter.next is not a function` is what you got for writing `async` out of habit. True, and about as useful as a smoke alarm that says "hm". Now the log tells you what went wrong and what to write:

```txt
The callback of 'orders.ship' returned a Promise. Write it as function* and yield* each step ...
Validation failed for action 'get' output. /total: Expected number; /items/1/sku: Expected string
```

- An output that fails its schema names up to five fields, each with its type when that has a plain name, such as `Expected number`. For a `Date` or a class it says `Expected another type`, and for a rule such as a minimum `Failed a check`. The log leaves out values, record keys and your custom messages. Your callers still see only the 500.
- An `async` callback that rejects gets its reason in the log too.
- A forgotten `yield*` before a returned Effect says so.
- An unknown field in `crud()` comes with the columns that your table does have.
- A port in use tells you to set `PORT` or pass `--port`.

The README's first app also runs now, together with the two commands after it. And the [Docker guide](https://www.brickkit.dev/docs/guides/deploy-with-docker) ships a 1.7 MB bundle, and leaves over 100 MB of `node_modules` at home. ([#400](https://github.com/get-brickkit/brick/pull/400) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#338](https://github.com/get-brickkit/brick/issues/338))

### 📡 A stream is a fine answer

An action may return a `Response`, such as a stream of events. `brick lint` then asked for an `output`, and with an `output` the call answered 500. You could please one of them, but not both.

Now an action needs no `output` when lint can see that every result is a `Response`:

```ts
execute: () =>
  Effect.succeed(
    new Response(events, { headers: { "content-type": "text/event-stream" } }),
  ),
```

When lint cannot see it, such as for a helper from another file, the message tells you what to write. The generated client does not read event streams, so call such an action with `fetch` or `EventSource`. ([#405](https://github.com/get-brickkit/brick/pull/405) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#399](https://github.com/get-brickkit/brick/issues/399))

### 🔧 Small repairs

- With `declaration: true`, you can export a `Brick.PromiseDatabase`, an action of a service with middleware, or a `TestApp.layer`. TypeScript used to stop because a type "cannot be named". It could be, but we had kept the name to ourselves. ([#405](https://github.com/get-brickkit/brick/pull/405) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#386](https://github.com/get-brickkit/brick/issues/386))
- A handler that returns `Response.error()` gets a 500 with the usual JSON body, and a line in the log. The request used to hang. ([#396](https://github.com/get-brickkit/brick/pull/396) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- The same goes for a plugin's middleware that returns `Response.error()`, or fails with status 0. It used to throw out of `app.fetch`. An `onError` that returns one counts as a failed hook: the log says so, and your client gets Brick's own 500. ([#408](https://github.com/get-brickkit/brick/pull/408) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- A resource that you declare after its `crud` gets an error that tells you to swap the two. ([#385](https://github.com/get-brickkit/brick/pull/385) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#362](https://github.com/get-brickkit/brick/issues/362))
- `syncSchema` on Postgres writes a default of `null`, a `jsonb` default and a literal `$1` correctly. `null` used to become the text `'null'`. ([#378](https://github.com/get-brickkit/brick/pull/378) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- `brick lint` no longer refuses a `format` annotation in a socket schema. ([#378](https://github.com/get-brickkit/brick/pull/378) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- `brick dev` notices a file that you save in the moment it starts watching. It used to miss that save, and then wait for another. ([#409](https://github.com/get-brickkit/brick/pull/409) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#379](https://github.com/get-brickkit/brick/issues/379))
- A test that moves its `TestClock` by days is fast when the app has a `workflowEngine`. The engine used to look for lost runs once for every 10 seconds that passed. The 28 tests of our booking example went from 30 seconds to half a second. ([#409](https://github.com/get-brickkit/brick/pull/409) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#352](https://github.com/get-brickkit/brick/issues/352))
- The docs tell the truth in two more places. An uploaded file's type is the `Content-Type` that the client sent, not the extension of its name. And the two cleanup guides delete every session that has expired by now: after downtime, their old code kept some for another night. If you copied it, copy it again. ([#397](https://github.com/get-brickkit/brick/pull/397) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#347](https://github.com/get-brickkit/brick/issues/347))
- The agent skill has a short first page and one file for each topic, so your coding agent finds the right rule sooner. ([#363](https://github.com/get-brickkit/brick/pull/363) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

- Upgrade `@brickkit/core` and `@brickkit/cli` together. A new `brick build` cannot build an app on an older core.
- Run `tsc`. The new types can stop code that compiled before. [Upgrade from 0.17](https://www.brickkit.dev/docs/upgrade-from-0-17#fix-the-crud-hooks-that-no-longer-compile) lists each case with its fix.
- A guard fails to refuse. It no longer compiles when it returns a value:

```ts
// Before
guard: () => Effect.succeed(isOwner),
// After
guard: () =>
  isOwner ? Effect.void : Effect.fail(new Forbidden({ message: "Owners only" })),
```

- If you made your app with `brick new --db postgres`, change one line in `docker-compose.yml` and run `docker compose up -d` again. Keep the volume. If your image is Postgres 17 or older, or you set `PGDATA`, change nothing: your data is at the old path.

```yaml
# Before
- postgres-data:/var/lib/postgresql/data
# After
- postgres-data:/var/lib/postgresql
```

- `brick lint` can show errors in a service called `tests`, `test` or `__tests__` that it skipped before.
- If you provide a `ConfigProvider` beside your migrations, put it around the layer instead. An app whose values come only from that provider does not start when it has a migration or a patch to apply:

```ts
// Before
layer: Layer.merge(Migrated, provider),
// After
layer: Layer.provideMerge(Migrated, provider),
```

- `brick db generate` can stop on branches that you merged long ago, once for each pair that changed the same thing, even if you corrected the migration by hand. The message has the steps, and a merge that you settled does not stop it again.
- If you deploy your SQLite migrations without their `snapshot.json` files, add them. Without them, a rebuild can still drop a column that came from another branch. If you ever merged two branches that changed one SQLite table, look whether each database still has every column. A column that is already gone comes back only from a backup.
- On Postgres, `brick db push` no longer drops an enum or a sequence that no table of your app uses. Drop a leftover one by hand.
- If a Postgres schema of yours holds only enums, you made it by hand, and the next `brick db generate` can write a `CREATE SCHEMA IF NOT EXISTS` for it. Keep the statement: it changes nothing where the schema exists.
- If two of your Postgres enums share a name in different schemas, and you created one of them by hand, the next `brick db generate` writes a `CREATE TYPE` for it. Delete that statement if your databases have the type.
- If a listener calls an email provider or another API, set `concurrency` on it. A backlog used to reach that API at about 50 calls a second, and now it goes as fast as the API answers.
- If a proxy in front of your sockets drops the `Sec-WebSocket-Protocol` header, let it pass. Without it, a browser client connects on its second try, and one with `reconnect: false` does not connect.

#### If an access option is in the wrong place

- Run `tsc`, then start the app once outside production. If an access option is in the wrong place, the app does not start. The error names the definition and says where the option goes.
- For each error, find out who could use that definition until now. In 0.18.4 and older, the check that you wrote there did not run. Look at your request logs and the audit log, and correct data that the wrong person changed.
- Search for `access:` on record actions and commands also when `tsc` is clean, because an `any` or plain JavaScript hides the mistake. `guard` goes beside `access`. For `crud()`, `guard` stays inside `access`.
- `crud()` has one `guard` for all operations. If `access` has a key such as `delete` or `write`, move that check into `guard` and test `operation` there. To switch an operation off, use `operations: { delete: false }`. Brick throws for the name of an operation. For another name, such as `write`, only `tsc` reports it.
- If you pass an instance of a class as a config, or as the `hooks` of `crud()`, and the app does not start, pass a plain object that holds the options itself.
- If your class for the `access` of `crud()` has other public members, `tsc` now reports them. Pass `{ guard, scope }` instead.
- If you cannot upgrade now, move `guard` beside `access` in your current version (up to 0.16, `authorize`). It works there in every version since 0.11.

#### If you use `Sensitive`

**An app that leaked may not start on 0.19.0 until you change its schema.** Start it once outside production. Each error names the service, the action and the field. Each change below can alter an answer, so check the clients that read it.

**1. A secret inside a container in a required field.** The error says `sensitive output field '/rows/*/token' is inside '/rows', which is removed unless reveal allows it`. Brick removes the whole container, so its field must be optional:

```ts
// Before: the token was sent
output: Schema.Struct({ rows: Schema.ReadonlyMap(Schema.String, Row) });
// After: `rows` is absent from the answer
output: Schema.Struct({
  rows: Schema.optionalKey(Schema.ReadonlyMap(Schema.String, Row)),
});
// Or: only the token is absent. `token` is optional in Row, and `execute` returns an array
output: Schema.Struct({ rows: Schema.Array(Row) });
```

When the output itself is the container, return a struct that holds it in an optional field, or return an array of rows. The same applies to a record with a `Sensitive` key.

If the field that holds the container is optional already, the app starts without an error, and the whole field is absent from the answer. Look for these: search for `Sensitive` inside `ReadonlyMap`, `ReadonlySet`, `HashMap`, `HashSet`, `Chunk`, `Option`, `Result` and `Exit`, and for `Schema.Record` with a `Sensitive` key.

**2. A mark on one side of `Schema.decodeTo`.** The error says `What it decodes from marks '/token', which the decoded schema does not`. Mark the field on both sides, under the same name, and make it optional:

```ts
const Token = Schema.optionalKey(Sensitive(Schema.String));
Schema.Struct({ id: Schema.String, token: Token }).pipe(
  Schema.decodeTo(Schema.Struct({ id: Schema.String, token: Token })),
);
```

To give the field another name on the wire, use `Schema.encodeKeys`, and not a transformation of your own.

**3. A secret that is one part of a string,** such as `id:secret`, which decodes to `{ id, secret }`. Brick cannot remove half of a string, so the mark covers the whole decoded value, and the error is the one of point 2. Make the whole field optional, and return the public part in a field of its own:

```ts
output: Schema.Struct({
  id: Schema.String,
  credential: Schema.optionalKey(Credential), // the marked string that decodes to { id, secret }
});
```

As an input, such a schema needs no change.

**4. A mark in a socket.** The error says `marks '/t' Sensitive, which sockets do not support yet`. It covers the input and output of `socket`, and raw sockets. Send an id over the socket, and load the secret with an action. If the client must have the value over the socket, remove the mark. Brick then no longer hides that value from logs.

**5. The caller must get the secret,** for example an API key that is shown once. Set `reveal: true` on the action, or a `reveal` function that decides for each field. With `reveal: true`, the errors of points 1 to 3 do not appear. A `reveal` function does not remove them.

If a value may have leaked, upgrading does not take it back. [The advisory](https://github.com/get-brickkit/brick/security/advisories/GHSA-rqg2-xq4x-gqf8) says what to look for, what to rotate, and what to do if you cannot upgrade now.

### Thank you

Code and bug reports: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

- [drizzle-kit](https://github.com/drizzle-team/drizzle-orm), whose `reconstruct` rebuilds a whole schema from its snapshots. `brick db generate` uses it.
- [versitygw](https://github.com/versity/versitygw), the local S3 server that we tried the Node file storage against.

## 0.18.4 (2026-12-25)

**Page 5,800 now loads like page one. Somebody must be reading it.**

### 📖 Deep pages without the walk

Our docs said that a cursor page "stays fast deep into the list". It did not. The database read every row before your page, and a list sorted by a Postgres timestamp sorted the whole table even for page one. Now a page starts at its cursor in the index:

| Page of 50 from 300,000 rows on Postgres | Before | After  |
| :--------------------------------------- | :----- | :----- |
| Sorted by an integer, 290,000 rows in    | 17 ms  | 0.3 ms |
| Sorted by a timestamp, first page        | 22 ms  | 0.2 ms |
| Sorted by a timestamp, 290,000 rows in   | 22 ms  | 0.2 ms |

You need an index on the sort field and then the id, such as `index().on(table.createdAt, table.id)`. A `real` column does not get faster. ([#382](https://github.com/get-brickkit/brick/pull/382) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🔁 `brick dev` stops chasing its own tail

If your SQLite file was in the same folder as your entry, the app wrote to it at startup, `brick dev` saw a change and restarted the app, and the app wrote to it at startup. Now it ignores SQLite files, and dot files such as `.DS_Store`. A change to `.env` still restarts the app. ([#381](https://github.com/get-brickkit/brick/pull/381) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

- **Cursors from an older version still work, with one catch.** On a Postgres timestamp, the one page after such a cursor can repeat or miss a row that shares its millisecond. If a job must see each row exactly once, let it finish before you upgrade, or start its list again.
- In a list sorted by a Postgres timestamp, rows of one millisecond now come in the order of their microseconds. Before, the id decided.

### Thank you

Code: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.18.3 (2026-12-25)

**A security release. Please upgrade.**

### 🛡️ A small form could block the process

A form with many fields, or a JSON body with many unknown keys, took far too long to read, before anyone had signed in. The advisory is [GHSA-q9mg-4wrj-wjmw](https://github.com/get-brickkit/brick/security/advisories/GHSA-q9mg-4wrj-wjmw), with severity high.

Brick now reads both in one pass. The answers and the order of the errors stay the same. ([#370](https://github.com/get-brickkit/brick/pull/370) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

Nothing to prepare. Upgrade soon if anyone outside can reach your app.

### Thank you

Code: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.18.2 (2026-12-24)

**Four bugs walked into a patch release. None of them walked out.**

### 🗃️ SQLite runs your whole migration

If you wrote a SQLite migration by hand, with several commands and no `--> statement-breakpoint` between them, only the first command ran. The migration was still recorded as applied. Now every command runs, and if one fails, nothing of that migration is applied. ([#331](https://github.com/get-brickkit/brick/pull/331) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#302](https://github.com/get-brickkit/brick/issues/302))

### 📭 An event can carry nothing

Emitting an event with a `null` or `Schema.Void` payload failed, and took the writes of your action down with it. Nothing is now a perfectly good thing to say. ([#331](https://github.com/get-brickkit/brick/pull/331) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#303](https://github.com/get-brickkit/brick/issues/303))

### 🌍 Your error page reaches the browser

A response that you made in `onError` had no CORS headers, so the browser hid it, and you debugged a CORS problem that was really a 500. Now it has them. ([#331](https://github.com/get-brickkit/brick/pull/331) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#304](https://github.com/get-brickkit/brick/issues/304))

### 📐 OpenAPI names that validators accept

`Where:article` is not a legal component name. It is `Where_article` now. ([#331](https://github.com/get-brickkit/brick/pull/331) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#305](https://github.com/get-brickkit/brick/issues/305))

### Before you upgrade

- A database that recorded a half-run SQLite migration is not repaired. If you have a hand-written migration with several commands, compare your tables with it, and add what is missing in a new migration.
- If you generate code from the OpenAPI document, the `Where:<resource>` types get a new name.

### Thank you

Code and all four bug reports: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.18.1 (2026-12-24)

**Three security fixes, and nothing else.**

### 🛡️ What is fixed

- `Sensitive` around a schema with a check, such as a minimum length, now hides the field: [GHSA-vf4f-hx98-vrch](https://github.com/get-brickkit/brick/security/advisories/GHSA-vf4f-hx98-vrch), severity high.
- Resource commands on Postgres that arrive together now take turns on the row: [GHSA-xp6w-7vmq-mv4m](https://github.com/get-brickkit/brick/security/advisories/GHSA-xp6w-7vmq-mv4m), severity high.
- An action that you call as another user now resolves the later middleware again: [GHSA-49m4-m24v-r43w](https://github.com/get-brickkit/brick/security/advisories/GHSA-49m4-m24v-r43w), severity medium.

([#330](https://github.com/get-brickkit/brick/pull/330) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

An app can stop starting when a **required** output field is `Sensitive` and has a check, because Brick now removes that field. Make it optional, or set `reveal`.

### Thank you

Code: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.18.0 (2026-12-24)

**Everything is called `Brick.Something` now. We ran out of verbs to put after `define`.**

### 🧱 One import, one way to do it

Brick had two ways to do most things, and you always found the other one in the docs. Now there is one. Listeners and schedules belong to a service, and secrets are Effect's own `Config`:

```ts
// Before
const stripeKey = defineSecret("STRIPE_KEY");
const orders = defineService("orders", { database });
const receipt = defineListener({ name: "receipt", on: placed, run });
export default brick({ services: [orders], events: { listeners: [receipt] } });

// After
import * as Brick from "@brickkit/core";
import { Config } from "effect";

const stripeKey = Config.Redacted("STRIPE_KEY");
const orders = Brick.Service("orders", { database, config: { stripeKey } });
orders.listener({ name: "receipt", on: placed, run });
export default Brick.App({ services: [orders] });
```

If values are missing at startup, one error names all of them. A codemod does most of the move, and prints what it leaves to you. ([#288](https://github.com/get-brickkit/brick/pull/288) and [#284](https://github.com/get-brickkit/brick/pull/284) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

Is there a `Config` that only a layer reads? List it in `Brick.App({ config })`, and the check covers it too. The lint rule `brick/declared-config` finds the ones you forgot. ([#292](https://github.com/get-brickkit/brick/pull/292) and [#293](https://github.com/get-brickkit/brick/pull/293) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### ☁️ Brick on Cloudflare

`@brickkit/alchemy` is a new package. Give it your app, and it creates the Queue, the Cron Triggers, the R2 buckets and the Durable Objects that the app needs, and nothing that it does not. If a database is missing, that is a compile error, and not a surprise at 2 in the morning.

When we released it, requests, Postgres, config and rate limits had run on real Cloudflare. Queues, crons, R2 and sockets had run only on its local runtime. [Run on Cloudflare](https://www.brickkit.dev/docs/guides/run-on-cloudflare) shows the way. ([#289](https://github.com/get-brickkit/brick/pull/289) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧩 Brick inside the Effect app you already have

`Brick.layer(app)` puts Brick's routes on your own `HttpRouter`, and leaves every other path alone. They share your layers and your connection pool. ([#285](https://github.com/get-brickkit/brick/pull/285) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### ⚡ Up to half the CPU for each request

Most of the CPU of a request was not Effect. It was our own steps around your handler. We were the slow colleague all along.

| Small action, compiled | Before  | After   |
| :--------------------- | :------ | :------ |
| CPU for each request   | 37.6 µs | 19.9 µs |
| Requests per second    | 31,000  | 50,900  |

That is our best case, an action that answers plain text. JSON, path parameters and a POST body save 33 to 40% of the CPU. These are medians of 7 rounds on a busy Mac, so trust the ratio more than the numbers. `Bun.serve({ fetch: app.fetch })`, which our docs told you to write, also stops answering 404 to everything. Sorry about that one. ([#294](https://github.com/get-brickkit/brick/pull/294) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📦 One file, no Bun on the server

`brick build --compile` turns your app into one executable. Our chat example starts in 24 ms instead of 81, and uses 47 MB of memory instead of 125 after 130,000 requests. A tiny action that only returns a constant gets a little slower, from 16 to 19 µs of CPU. Bun calls its compiler experimental, so `server.js` stays the default. ([#299](https://github.com/get-brickkit/brick/pull/299) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 👯 Two processes that get along

Run two copies of an app, or let one die at a bad moment, and seven things could go wrong. All seven are fixed:

- An event that crashes its process is now parked after its last attempt. It used to come back forever.
- A listener that never returned kept its slot, until the process delivered nothing at all.
- During a deploy, the old and the new version reset each other's schedules, and an `every` schedule could stop.
- A manual `trigger()` could answer `true` and never run.
- Two processes could publish socket messages in the wrong order, and the client dropped the older one.
- A short Redis outage lost socket messages without a sign. Now they arrive, or `onGap` runs.
- After a long storage outage, a webhook that was already handled could run again.

([#287](https://github.com/get-brickkit/brick/pull/287) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🔌 Sockets, rooms and dropped connections

A client in more than 32 rooms could not come back after a dropped connection. `close()` inside a listener did not close. Some missed messages were lost without `onGap`. All of that is fixed. ([#327](https://github.com/get-brickkit/brick/pull/327) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#310](https://github.com/get-brickkit/brick/issues/310), [#311](https://github.com/get-brickkit/brick/issues/311), [#312](https://github.com/get-brickkit/brick/issues/312), [#318](https://github.com/get-brickkit/brick/issues/318), [#319](https://github.com/get-brickkit/brick/issues/319), [#324](https://github.com/get-brickkit/brick/issues/324) and [#325](https://github.com/get-brickkit/brick/issues/325))

### 📅 30 February is not a day

`crud()` took 30 February and saved 2 March. Now it answers 400. Paging on Postgres could repeat a page forever or skip rows for some column types, and a malformed uuid or number answered 500. Those are fixed too. A Postgres `interval` now reaches your hooks as text, such as `1 day 02:00:00`. ([#328](https://github.com/get-brickkit/brick/pull/328) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#309](https://github.com/get-brickkit/brick/issues/309), [#314](https://github.com/get-brickkit/brick/issues/314), [#315](https://github.com/get-brickkit/brick/issues/315), [#316](https://github.com/get-brickkit/brick/issues/316), [#317](https://github.com/get-brickkit/brick/issues/317), [#321](https://github.com/get-brickkit/brick/issues/321) and [#322](https://github.com/get-brickkit/brick/issues/322))

### 🕑 The night the clocks change

A cron schedule in the hour that the clocks skip lost every run after the first. `*/15 2 * * *` now runs four times that night, as it should. ([#306](https://github.com/get-brickkit/brick/pull/306) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🫙 No fields means no fields

An action with `input: Schema.Struct({})` answered 200 to anything you sent it, and handed the extra keys to your code. Now it answers 400, as every other input does. ([#298](https://github.com/get-brickkit/brick/pull/298) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🩹 Patches wait their turn

Two deploys that ran patches together could hang forever, or one could fail because the other was slow. The second one now waits and says so in the log. ([#326](https://github.com/get-brickkit/brick/pull/326) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#301](https://github.com/get-brickkit/brick/issues/301), [#313](https://github.com/get-brickkit/brick/issues/313), [#320](https://github.com/get-brickkit/brick/issues/320) and [#323](https://github.com/get-brickkit/brick/issues/323))

### 🛡️ Security

`crud()` refuses `filter` and `sort` on a field with `scrub`. The advisory is [GHSA-vx2r-85mh-mhpq](https://github.com/get-brickkit/brick/security/advisories/GHSA-vx2r-85mh-mhpq), severity medium. ([#329](https://github.com/get-brickkit/brick/pull/329) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

This is a breaking release. [Upgrade from 0.17](https://www.brickkit.dev/docs/upgrade-from-0-17) has the codemod and the full list. Read these first:

- **Name each database after its migrations folder.** `Brick.Database` takes a name, and `brick db` looks in `drizzle/<name>`. If your database had no name, give it the name of the first service that used it. With another name, `brick db` generates your migrations again.
- **`KEY=` in `.env` now counts as missing.** It used to be an empty string. If you empty `DATABASE_URL` to keep tests away from a real database, and the app has a default URL, the tests now reach that default.
- **A listener stops after 60 seconds** and is tried again. Set `claimTimeout` on each one that needs longer.
- **An app can stop starting** when `crud()` has a text filter on a Postgres column that is not text, a sort or an ordered filter on a SQLite `blob` bigint, or a `filter` or `sort` on a field with `scrub`. The error names the field.

The routes and the framework's tables stay as they are, and so do most clients. Three things can surprise one:

- Extra keys for an action without input fields now answer 400.
- 30 February, sent to a `crud()` route, now answers 400.
- A socket client that you wrote by hand sees a new `$join` frame with `assigned: true` on a socket with `replay`. It can ignore it.

### Thank you

Code and bug reports: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

- [TLA-ts](https://github.com/aidenybai/tla-ts), a model checker for TypeScript. It pointed at six of the seven bugs in "Two processes that get along", and we reproduced each one on real Postgres and Redis.
- [Alchemy](https://github.com/alchemy-run/alchemy), which does the work of creating things on Cloudflare in `@brickkit/alchemy`.
- [Bun](https://github.com/oven-sh/bun), whose compiler in 1.5 makes `brick build --compile` possible.

## 0.17.2 (2026-12-24)

**A short one: a security fix, a newer Effect, and homework.**

### 🛡️ A read-only resource is read-only

A `crud()` resource with no writable field accepted writes. It refuses them now. The advisory is [GHSA-p527-4fcc-p54f](https://github.com/get-brickkit/brick/security/advisories/GHSA-p527-4fcc-p54f), severity high. ([#295](https://github.com/get-brickkit/brick/pull/295) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🧬 Effect 4.2

Brick now needs `effect` 4.2.1 or a later 4.x, so you can use it next to libraries that need 4.2. ([#283](https://github.com/get-brickkit/brick/pull/283) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🎓 Learn Brick without installing Brick

The [interactive tutorial](https://www.brickkit.dev/tutorial) has twelve lessons, and your app runs in your browser. It checks your homework, and there is a "Show answer" button. We will not tell anyone. ([4166c7d](https://github.com/get-brickkit/brick/commit/4166c7d1) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

Update the Effect packages together with Brick: `effect@^4.2.1`, and `@effect/sql-pg@^4.2.1` or `@effect/sql-sqlite-bun@^4.2.1`.

### Thank you

Code: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

## 0.17.1 (2026-12-08)

**The day after. We built real apps on 0.17.0, and came back with a shopping list.**

### 🚦 Rate limits on raw endpoints

A tracking pixel or a redirect can now have a `rateLimit`, and `onRateLimited` answers in your own format. You also choose what happens while the storage of the limit is down: keep counting in memory, or refuse with 503. ([#279](https://github.com/get-brickkit/brick/pull/279) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🪝 Webhooks for many tenants

If each of your customers has a webhook secret of their own, `secret` can now be a function that looks it up for each request. And `absolutePath: "/webhooks/stripe"` serves a webhook at the URL that the provider already has. ([#278](https://github.com/get-brickkit/brick/pull/278) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 📎 Files: show them, stream them, keep their names

- `url(id, { disposition: "inline" })` lets a browser show an image or a PDF. Types that can run code still download.
- `putStream` stores a stream without holding it in memory. A 1.5 GiB stream to a local folder peaked at 74 MB.
- `files.in(tenant, { ids: "key" })` works with keys that are already in your bucket.

([#280](https://github.com/get-brickkit/brick/pull/280) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🐢 Listeners with a speed limit

`concurrency: 2` runs at most two deliveries of a listener at once in one process. `claimTimeout: "10 minutes"` gives a slow one the time it needs. ([#277](https://github.com/get-brickkit/brick/pull/277) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🔧 And a type

A wrapper around `service.tool` can leave out `public` again. The upgrade guide from 0.16 also covers more of what 0.17 does differently. ([#276](https://github.com/get-brickkit/brick/pull/276) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### Before you upgrade

Nothing to prepare. If you wrote your own fake of a file storage for tests, it now needs a `putStream`.

### Thank you

Code: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

- [SeaweedFS](https://github.com/seaweedfs/seaweedfs), the S3 server that we tried the streaming uploads against.

## 0.17.0 (2026-12-07)

**We had two frameworks in one repository. They had a long talk, and Effect kept the house.**

### 🧱 Brick is Effect only

`@brickkit/effect` is now `@brickkit/core`. The Elysia and TypeBox version, `@brickkit/crud`, and the Redis and BullMQ worlds are gone, with no aliases. Handlers are generators, and `ctx` carries much less:

```ts
// Before
execute: async ({ input, ctx, error }) => {
  ctx.logger.info("refunding");
  if (!(await ctx.deps.carrier.cancel(input.id))) throw error.ALREADY_SHIPPED();
};

// After
execute: function* ({ input }) {
  yield* Effect.log("refunding");
  const carrier = yield* Carrier;
  if (!(yield* carrier.cancel(input.id)))
    return yield* new AlreadyShipped({ message: "Already shipped" });
}
```

The typed client of 0.16 keeps working. The routes, the JSON and the socket protocol are held to recordings of what 0.16 answered, and "Before you upgrade" lists what is different on purpose. ([#203](https://github.com/get-brickkit/brick/pull/203), [#184](https://github.com/get-brickkit/brick/pull/184) and [#186](https://github.com/get-brickkit/brick/pull/186) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🎯 Errors and users with real types

- **Errors are classes.** List them in `errors`, and the compiler checks that your action fails only with those, or with a standard one such as `NotFound`. ([#188](https://github.com/get-brickkit/brick/pull/188) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- **Auth is a middleware.** It provides an `Actor`, and your action asks for it with `yield* Actor`. No more `ctx.user` of type "good luck". ([#191](https://github.com/get-brickkit/brick/pull/191) and [#275](https://github.com/get-brickkit/brick/pull/275) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🐣 `brick new` and `brick add`

`bunx @brickkit/cli new my-app` writes an app that installs, passes its own lint and tests, and answers requests. `brick add action refund` then puts each new piece in the right folder. If it cannot do that safely, it says what to do and leaves your files alone. ([#270](https://github.com/get-brickkit/brick/pull/270) and [#268](https://github.com/get-brickkit/brick/pull/268) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🏭 Things that run without a request

- `background("poll", effect, { every: "30 seconds" })` replaces the loop you started by hand. One app can run as `api`, `worker` or both. ([#193](https://github.com/get-brickkit/brick/pull/193) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- Patches are data changes that run once for each database, after the migrations. ([#181](https://github.com/get-brickkit/brick/pull/181) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- `brick events` lists the deliveries that gave up, and `--retry` gives them another go. ([#252](https://github.com/get-brickkit/brick/pull/252) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#223](https://github.com/get-brickkit/brick/issues/223))
- The dashboard shows workflow runs in its own view, with each attempt. ([#182](https://github.com/get-brickkit/brick/pull/182) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🎁 Smaller presents

- `status: 201` on an action, `rateLimit` on `crud()`, and `socket.id` and a `leave` handler for presence. ([#271](https://github.com/get-brickkit/brick/pull/271) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))
- `stripeSignature` checks Stripe webhooks, so you can delete yours. Sockets accept clients that send no `Origin`, such as Bun and Node. ([#255](https://github.com/get-brickkit/brick/pull/255) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#224](https://github.com/get-brickkit/brick/issues/224), [#225](https://github.com/get-brickkit/brick/issues/225) and [#226](https://github.com/get-brickkit/brick/issues/226))
- The agent skill comes with the npm package, so it matches the version you installed. ([#179](https://github.com/get-brickkit/brick/pull/179) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji))

### 🗄️ Migrations that keep your rows

On SQLite, a migration that rebuilt a table could delete the rows of the tables that refer to it. Brick now keeps them, and rolls back if a reference would break. ([#245](https://github.com/get-brickkit/brick/pull/245) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#243](https://github.com/get-brickkit/brick/issues/243))

Two processes that start together no longer race to create the same tables. ([#242](https://github.com/get-brickkit/brick/pull/242) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#208](https://github.com/get-brickkit/brick/issues/208) and [#209](https://github.com/get-brickkit/brick/issues/209)) And if you came from `@brickkit/effect`, your app can now read the folder that `brick db generate` writes when it starts. ([#240](https://github.com/get-brickkit/brick/pull/240) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#206](https://github.com/get-brickkit/brick/issues/206) and [#207](https://github.com/get-brickkit/brick/issues/207))

### 🔦 `brick dev` tells you what happened

Log lines from schedules and listeners went nowhere, and a 500 printed no cause. Now both are in your terminal, and the dashboard shows requests without a setting. ([#241](https://github.com/get-brickkit/brick/pull/241) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#212](https://github.com/get-brickkit/brick/issues/212) and [#213](https://github.com/get-brickkit/brick/issues/213)) ([#249](https://github.com/get-brickkit/brick/pull/249) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#214](https://github.com/get-brickkit/brick/issues/214), [#218](https://github.com/get-brickkit/brick/issues/218) and [#234](https://github.com/get-brickkit/brick/issues/234))

### Before you upgrade

This is a breaking release, and one app moves all at once. [Upgrade from 0.16](https://www.brickkit.dev/docs/upgrade-from-0-16) goes through it area by area. Check these before you deploy:

- **Unknown input keys answer 400.** Set `strict: false` on an action whose callers send extra ones.
- **A missing field is one item in `errors`.** It used to be two. ([#251](https://github.com/get-brickkit/brick/pull/251) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#229](https://github.com/get-brickkit/brick/issues/229))
- **An MCP endpoint can move.** Mounted as a plugin endpoint, it is under the prefix, at `/api/mcp` and not `/mcp`. Point your MCP clients there.
- **Two actions on one route stop the app at startup.** The second one used to be ignored. ([#251](https://github.com/get-brickkit/brick/pull/251) by [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji), who also reported [#231](https://github.com/get-brickkit/brick/issues/231))
- **There is no way back to 0.16 for a database** after 0.17 has migrated it. Make a backup first.

### Thank you

Code and bug reports: [@Chandraprakash-Darji](https://github.com/Chandraprakash-Darji).

- [Effect](https://github.com/Effect-TS/effect), which the whole framework now stands on.
- [Drizzle](https://github.com/drizzle-team/drizzle-orm), for the Effect drivers in its 1.0 release candidates.
- [skills](https://github.com/vercel-labs/skills), which links the agent skill from the installed package.

Older versions have their notes on [GitHub](https://github.com/get-brickkit/brick/releases).
