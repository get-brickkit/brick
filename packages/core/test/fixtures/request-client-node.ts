import assert from "node:assert/strict";
import * as Brick from "../../src";
import { createRequestClient } from "../../src/client";
import {
  contract,
  cookiesOf,
  gate,
  hung,
  pageOf,
  services,
} from "./request-client-app";

const app = Brick.App({ services, requestLogging: false });

await assert.rejects(
  createRequestClient({ app, request: pageOf(), contract }).users.me({ n: 1 }),
  { code: "UNAUTHORIZED", status: 401 },
);

const pages = Array.from({ length: 50 }, (_, n) => n);
gate.size = pages.length * 2;
await Promise.all(
  pages.map(async (n) => {
    const api = createRequestClient({
      app,
      request: pageOf(`user${n}`),
      contract,
    });
    assert.deepEqual(
      await Promise.all([api.users.me({ n }), api.users.save({ n })]),
      [
        { id: `user${n}`, n },
        { id: `user${n}`, n },
      ],
    );
  }),
);

const cookies: string[] = [];
await createRequestClient({
  app,
  request: pageOf(),
  contract,
  onSetCookie: (value) => cookies.push(value),
}).open.cookies({ status: 200, tag: "x" });
assert.deepEqual(cookies, cookiesOf("x"));

const leaving = new AbortController();
const call = createRequestClient({
  app,
  request: pageOf("ada", { signal: leaving.signal }),
  contract,
}).open.hang();
await hung.started.promise;
leaving.abort(new Error("closed"));
await assert.rejects(call, { name: "AbortError" });

// Node refuses a 204 with a body, even an empty one.
const empty = createRequestClient({
  app: { fetch: async () => new Response(null, { status: 204 }) },
  request: pageOf(),
  contract,
});
assert.equal(await empty.open.headers({}), undefined);

// Node gives a text a content type, and then JSON is not read as JSON.
const untyped = createRequestClient({
  app: {
    fetch: async () => new Response(new TextEncoder().encode('{"name":"ada"}')),
  },
  request: pageOf(),
  contract,
});
assert.deepEqual(await untyped.open.headers({}), { name: "ada" });

console.log("done");
process.exit(0);
