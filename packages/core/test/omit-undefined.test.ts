import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { defineEvents, encodePayload } from "../src/events/catalog";
import { omitUndefined } from "../src/omit-undefined";
import { socketCodecs } from "../src/socket-schema";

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

    const { row } = defineEvents("probe", { row: Row });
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
