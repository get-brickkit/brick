import { expect, it, onTestFinished } from "bun:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { Effect, Schema, Stream } from "effect";
import * as Brick from "../../core/src";
import { recordSpans } from "../../core/test/record-spans";
import { s3 } from "../src";
import { S3_PART_SIZE } from "../src/s3-client";
import { fakeS3 } from "./fake-s3";
import { storage } from "./storage";

it("records each call to S3 by its method and path, and no key, token or signature, also when one fails", async () => {
  onTestFinished(recordSpans());
  const fake = fakeS3();
  onTestFinished(() => void fake.server.stop(true));
  // Bun's `fetch` names the URL in the error for such an answer.
  const broken = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end("not http\r\n\r\n"));
  }).listen(0, "127.0.0.1");
  await once(broken, "listening");
  onTestFinished(() => void broken.close());
  const { port } = broken.address() as { port: number };
  const files = (endpoint: string) =>
    storage(
      s3({
        bucket: "b",
        endpoint,
        accessKeyId: "AKtraced",
        secretAccessKey: "SK",
        sessionToken: "traced+/=",
      }),
    ).in("acme", { ids: "key" });

  const crm = Brick.Service("crm");
  crm.action({
    name: "all",
    public: true,
    output: Schema.Array(Schema.String),
    execute: function* () {
      const good = files(fake.endpoint);
      yield* good.put(new Blob(["x"], { type: "image/png" }), { id: "small" });
      yield* good.putStream(Stream.make(new Uint8Array(S3_PART_SIZE + 1)), {
        id: "big",
        maxBytes: 1e9,
      });
      yield* good.get("small");
      yield* good.url("small", { disposition: "inline" });
      yield* good.delete("small");
      const bad = files(`http://127.0.0.1:${port}`);
      const failures: string[] = [];
      for (const call of [
        Effect.asVoid(bad.get("k")),
        Effect.asVoid(bad.put(new Blob(["x"]), { id: "k" })),
      ])
        yield* Effect.catch(call, ({ message }) =>
          Effect.sync(() => void failures.push(message)),
        );
      return failures;
    },
  });
  const app = Brick.App({ services: [crm] });
  await app.start();
  onTestFinished(() => app.stop());
  const answer = await app.fetch(
    new Request("http://app/api/crm/all", { method: "POST" }),
  );
  expect(answer.status).toBe(200);
  const spans = Brick.spanStore.spans();
  const host = `localhost:${fake.server.port}`;
  expect(
    spans.map(({ name }) => name).filter((name) => name.includes(host)),
  ).toEqual([
    `PUT ${host}/b/acme/small`,
    `POST ${host}/b/acme/big`,
    `PUT ${host}/b/acme/big`,
    `PUT ${host}/b/acme/big`,
    `POST ${host}/b/acme/big`,
    `GET ${host}/b/acme/small`,
    `HEAD ${host}/b/acme/small`,
    `DELETE ${host}/b/acme/small`,
  ]);
  const failed = spans.filter(({ name }) => name.includes(`:${port}/`));
  expect(failed.length).toBeGreaterThan(1);
  expect(JSON.stringify(failed)).toContain("fetching");
  expect(JSON.stringify([spans, await answer.json()])).not.toMatch(
    /AKtraced|\bSK\b|traced|X-Amz|Signature|AWS4/i,
  );
});
