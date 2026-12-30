// Run by Node, from `node-files.test.ts`: file storage and `app.fetch` where there is no Bun.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { openAsBlob } from "node:fs";
import { truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Effect, Fiber, Schema, Stream } from "effect";
import * as Brick from "../../../core/src";
import { hmacSignature, webhook } from "../../../webhooks/src";
import { files, s3 as localS3 } from "../../src";
import { storage } from "../storage";
import { recordSpans } from "../../../core/test/record-spans";

const [endpoint, slowEndpoint, failingEndpoint, dir] = process.argv.slice(2);
assert.equal(typeof Bun, "undefined");

const MiB = 1024 * 1024;
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const flip = <A, E>(effect: Effect.Effect<A, E>) => run(Effect.flip(effect));
const digest = (bytes: ArrayBuffer | Uint8Array) =>
  createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
const s3 = (endpoint: string | undefined, options = {}) =>
  localS3({
    bucket: "crm-uploads",
    prefix: "files/",
    endpoint,
    accessKeyId: "AK",
    secretAccessKey: "SK",
    sessionToken: "a/b+c==",
    ...options,
  });
const body = (mib: number) =>
  Array.from({ length: mib }, (_, i) => new Uint8Array(MiB).fill(i));

for (const driver of [s3(endpoint), localS3({ local: dir })]) {
  const files = storage(driver).in("acme corp", { ids: "key" });
  const id = "docs/a b+c 日本.txt";
  const put = files.put(new Blob(["hey"], { type: "text/plain" }), { id });
  assert.deepEqual(await run(put), { id, size: 3, contentType: "text/plain" });
  const read = await run(files.get(id));
  assert.equal(await read!.text(), "hey");
  assert.equal(read!.type, "text/plain");

  const chunks = body(19);
  const big = files.putStream(Stream.fromIterable(chunks), {
    maxBytes: 100 * MiB,
    id: "big",
  });
  assert.equal((await run(big)).size, 19 * MiB);
  const stored = await (await run(files.get("big")))!.arrayBuffer();
  assert.equal(digest(stored), digest(Buffer.concat(chunks)));

  const replace = (
    stream: Stream.Stream<Uint8Array, string>,
    maxBytes: number,
  ) => flip(files.putStream(stream, { maxBytes, id }));
  const cut = Stream.concat(Stream.fromIterable(body(9)), Stream.fail("cut"));
  assert.equal(await replace(cut, 100 * MiB), "cut");
  const over = await replace(Stream.fromIterable(body(9)), 8 * MiB);
  assert.match((over as Error).message, /longer than maxBytes/);
  assert.equal(await (await run(files.get(id)))!.text(), "hey");

  await run(files.delete(id));
  assert.equal(await run(files.get(id)), undefined);
}

{
  // Node refuses a file on disk that changed since it was opened.
  const files = storage(s3(endpoint)).in("acme", { ids: "key" });
  const path = join(dir!, "../source.bin");
  for (const mib of [1, 101]) {
    await writeFile(path, new Uint8Array(mib * MiB).fill(mib));
    const file = await openAsBlob(path);
    assert.equal((await run(files.put(file, { id: "disk" }))).size, mib * MiB);
    await truncate(path, 5);
    await flip(files.put(file, { id: "disk" }));
    const kept = await (await run(files.get("disk")))!.arrayBuffer();
    assert.equal(digest(kept), digest(new Uint8Array(mib * MiB).fill(mib)));
  }
  await run(files.delete("disk"));
}

{
  const files = storage(s3(endpoint)).in("acme");
  const page = await run(files.put(new Blob(["x"], { type: "text/html" })));
  const pdf = await run(
    files.put(new Blob(["%PDF"], { type: "application/pdf" })),
  );
  const link = async (id: string, options = {}) => {
    const url = await run(files.url(id, options));
    assert.equal((await fetch(url)).status, 200);
    const query = new URL(url).searchParams;
    return [
      query.get("response-content-disposition"),
      query.get("response-content-type"),
    ];
  };
  const inline = { disposition: "inline", download: "é.pdf" };
  const names = `filename="_.pdf"; filename*=UTF-8''%C3%A9.pdf`;
  assert.deepEqual(await link(pdf.id), ["attachment", null]);
  assert.deepEqual(await link(pdf.id, inline), [
    `inline; ${names}`,
    "application/pdf",
  ]);
  assert.deepEqual(await link(page.id, inline), [`attachment; ${names}`, null]);
}

{
  const files = storage(s3(slowEndpoint)).in("acme");
  const waiting = Stream.concat(Stream.fromIterable(body(9)), Stream.never);
  const fiber = Effect.runFork(files.putStream(waiting, { maxBytes: 1e9 }));
  await new Promise((resolve) => setTimeout(resolve, 500));
  await run(Fiber.interrupt(fiber));
}

const closed = createServer().listen(0);
await once(closed, "listening");
const { port } = closed.address() as { port: number };
await new Promise((resolve) => closed.close(resolve));
for (const [driver, message] of [
  [s3(failingEndpoint), /S3 failed writing a file \(InternalError\)$/],
  [
    s3(`http://localhost:${port}`),
    /S3 failed writing a file \(ECONNREFUSED\)$/,
  ],
  [s3(endpoint, { secretAccessKey: "no" }), /\(SignatureDoesNotMatch\)$/],
  [s3(endpoint, { accessKeyId: "" }), /^s3\(\): no credentials/],
] as const) {
  const files = storage(driver).in("acme");
  const error = await flip(
    files.putStream(Stream.fromIterable(body(17)), { maxBytes: 1e9 }),
  );
  assert.match((error as Error).message, message);
}

const uploads = files("uploads", { driver: localS3({ local: dir }) });
const crm = Brick.Service("crm", { uses: [uploads] });
crm.action({
  name: "attach",
  public: true,
  input: Schema.Struct({
    file: Brick.UploadedFile({ maxSize: MiB, accept: ["text/plain"] }),
  }),
  output: Schema.String,
  execute: function* ({ input }) {
    const mine = uploads.in("acme");
    return yield* mine.url((yield* mine.put(input.file)).id);
  },
});
// Node's fetch quotes a header it cannot send in its error, and the app traces fetch.
crm.action({
  name: "traced",
  public: true,
  execute: function* () {
    const failures: string[] = [];
    for (const options of [
      {},
      { sessionToken: "s3cret\nvalue" },
      { accessKeyId: "s3cret\n" },
      { region: "s3cret\n" },
      { secretAccessKey: "s3cret\n" },
    ])
      yield* storage(s3(endpoint, options))
        .in("acme")
        .put(new Blob(["x"]))
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => void failures.push(error.message)),
          ),
        );
    return failures;
  },
});
webhook(crm, {
  name: "hook",
  verify: hmacSignature({ header: "x-signature", secret: "s" }),
  maxBodyBytes: 1000,
  input: Schema.Any,
  eventId: () => Effect.succeed("1"),
  execute: () => Effect.void,
});
recordSpans();
const app = Brick.App({
  services: [crm],
  endpoints: [
    {
      method: "POST",
      path: "/up",
      streamBody: true,
      handler: ({ request, query }) =>
        uploads
          .in("acme")
          .putStream(
            Stream.fromReadableStream({
              evaluate: () => request.body!,
              onError: String,
            }),
            { maxBytes: Number(query.max) },
          )
          .pipe(
            Effect.map(({ size }) => ({ size })),
            Effect.catchTag("StorageError", () =>
              Effect.succeed(new Response(null, { status: 413 })),
            ),
          ),
    },
  ],
});
await app.start();
const form = new FormData();
form.append("file", new Blob(["hello"], { type: "text/plain" }), "a.txt");
const answer = await app.fetch(
  new Request("http://app/api/crm/attach", { method: "POST", body: form }),
);
assert.equal(answer.status, 200);
const file = await app.fetch(new Request(`http://app${await answer.text()}`));
assert.equal(await file.text(), "hello");
const traced = await app.fetch(
  new Request("http://app/api/crm/traced", { method: "POST" }),
);
const failures = await traced.json();
assert.equal(failures.length, 4);
const spans = Brick.spanStore.spans();
assert.ok(spans.some((span) => span.name.startsWith("PUT localhost")));
assert.doesNotMatch(
  JSON.stringify([failures, spans]),
  /s3cret|a\/b\+c==|a%2Fb%2Bc|Signature=/,
);
// A request's body as Node servers make it, with more waiting than the web stream takes. Cancelled in the turn of a
// read, it throws where nothing catches it, and ends this process.
const received = async (ends = false) => {
  const source = new Readable({ read() {} });
  for (let i = 0; i < 8; i++) source.push(Buffer.alloc(64 * 1024));
  if (ends) source.push(null);
  const stream = Readable.toWeb(
    source,
  ) as unknown as ReadableStream<Uint8Array>;
  await new Promise((resolve) => setTimeout(resolve, 5));
  return stream;
};
for (const driver of [s3(endpoint), localS3({ local: dir })])
  for (const change of [
    (chunks: Stream.Stream<Uint8Array, unknown>) => chunks,
    Stream.mapEffect(() => Effect.fail("the caller's own check")),
  ]) {
    const stream = await received();
    const chunks = Stream.fromReadableStream({
      evaluate: () => stream,
      onError: (error) => error,
    });
    const files = storage(driver).in("acme");
    await flip(files.putStream(change(chunks), { maxBytes: 1000 }));
  }
const refused = await app.fetch(
  new Request("http://app/api/crm/hook", {
    method: "POST",
    body: await received(),
    duplex: "half",
  } as RequestInit),
);
assert.equal(refused.status, 413);
for (const [max, status] of [
  [MiB, 200],
  [1000, 413],
] as const) {
  const answered = await app.fetch(
    new Request(`http://app/up?max=${max}`, {
      method: "POST",
      body: await received(max === MiB),
      duplex: "half",
    } as RequestInit),
  );
  assert.equal(answered.status, status);
  if (status === 200)
    assert.deepEqual(await answered.json(), { size: 512 * 1024 });
}
await new Promise((resolve) => setTimeout(resolve, 50));
await app.stop();
console.log("done");
