import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { makeEvents, encodePayload } from "../src/events/catalog";
import { omitUndefined } from "../src/omit-undefined";
import { socketCodecs } from "../../sockets/src/socket-schema";

const Row = Schema.Struct({
  name: Schema.String,
  domain: Schema.optional(Schema.String),
});

describe("omitUndefined", () => {
  it("keeps an own __proto__ key as a key", () => {
    const copy = omitUndefined(
      JSON.parse('{"__proto__":{"a":1},"b":1}'),
    ) as any;
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.keys(copy)).toEqual(["__proto__", "b"]);
  });

  it("drops undefined keys at every depth and keeps the rest", () => {
    const date = new Date(0);
    expect(
      omitUndefined({
        a: undefined,
        b: null,
        c: { d: undefined, e: 1 },
        f: [{ g: undefined }, undefined],
        date,
      }),
    ).toEqual({ b: null, c: { e: 1 }, f: [{}, undefined], date });
  });
});

describe("a socket message and an event payload", () => {
  it("leave out a key that holds undefined", async () => {
    const codecs = socketCodecs({ row: Row });
    expect(
      await Effect.runPromise(
        codecs.frame("row", { name: "a", domain: undefined }),
      ),
    ).toBe('{"event":"row","data":{"name":"a"}}');

    const { row } = makeEvents("probe", { row: Row });
    expect(
      await Effect.runPromise(
        encodePayload(row, { name: "a", domain: undefined }),
      ),
    ).toEqual({ name: "a" });
  });

  it("keeps a key a schema requires as undefined, encoded as null", async () => {
    const codecs = socketCodecs({
      row: Schema.Struct({ a: Schema.UndefinedOr(Schema.String) }),
    });
    expect(await Effect.runPromise(codecs.frame("row", { a: undefined }))).toBe(
      '{"event":"row","data":{"a":null}}',
    );
  });
});

describe("an action's output", () => {
  const answer = async (output: any, value: unknown) => {
    const service = Brick.Service("omits");
    service.action({
      name: "get",
      method: "GET",
      path: "/",
      public: true,
      output,
      execute: () => Effect.succeed(value as never),
    });
    const app = Brick.App({ services: [service], requestLogging: false });
    const response = await app.fetch(new Request("http://localhost/api/omits"));
    return [response.status, await response.json()];
  };
  const nested = (field: unknown) =>
    Schema.Struct({ rows: Schema.Array(Schema.Struct({ a: field as any })) });

  it("leaves out an optional key that holds undefined, however deep", async () => {
    for (const field of [
      Schema.optional(Schema.String),
      Schema.optionalKey(Schema.String),
    ])
      expect(
        await answer(nested(field), { rows: [{ a: "x" }, { a: undefined }] }),
      ).toEqual([200, { rows: [{ a: "x" }, {}] }]);
  });

  it("answers null for a key that must be there and may be undefined", async () => {
    expect(
      await answer(nested(Schema.UndefinedOr(Schema.String)), {
        rows: [{ a: undefined }],
      }),
    ).toEqual([200, { rows: [{ a: null }] }]);
  });

  it("leaves out undefined inside a date's neighbour, a union, a record and an open value", async () => {
    const day = new Date(0);
    const output = Schema.Struct({
      at: Schema.Date,
      either: Schema.Union([
        Schema.Struct({ b: Schema.optionalKey(Schema.Number) }),
        Schema.Null,
      ]),
      open: Schema.Unknown,
    });
    expect(
      await answer(output, {
        at: day,
        either: { b: undefined },
        open: { c: undefined, d: 1 },
      }),
    ).toEqual([200, { at: day.toISOString(), either: {}, open: { d: 1 } }]);
  });

  it("keeps the keys of a union's record when one of them holds undefined", async () => {
    const output = Schema.Union([
      Schema.Record(Schema.String, Schema.Number),
      Schema.Struct({ a: Schema.Number }),
    ]);
    expect(await answer(output, { a: 1, c: 2, b: undefined })).toEqual([
      200,
      { a: 1, c: 2 },
    ]);
  });

  it("leaves out undefined from a record, and from a schema that holds itself", async () => {
    expect(
      await answer(Schema.Record(Schema.String, Schema.Number), {
        a: 1,
        b: undefined,
      }),
    ).toEqual([200, { a: 1 }]);
    const later = Schema.Array(
      Schema.suspend(() =>
        Schema.Struct({ v: Schema.optional(Schema.Number) }),
      ),
    );
    expect(await answer(later, [{ v: undefined }, { v: 1 }])).toEqual([
      200,
      [{}, { v: 1 }],
    ]);
  });

  it("drops a key it does not declare, and refuses undefined for one it needs", async () => {
    expect(
      await answer(nested(Schema.String), {
        rows: [{ a: "x", secret: undefined }],
      }),
    ).toEqual([200, { rows: [{ a: "x" }] }]);
    const [status, body] = await answer(nested(Schema.String), {
      rows: [{ a: undefined }],
    });
    expect(status).toBe(500);
    expect(body.code).toBe("VALIDATION_FAILED");
  });
});
