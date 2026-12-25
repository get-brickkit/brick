import {
  Chunk,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Result,
  Schema,
  SchemaTransformation,
} from "effect";
import * as Brick from "../src";

/** A small seeded generator (mulberry32), so a failing case can be run again by its seed. */
export function randomOf(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (odds: number) => next() < odds,
    int: (below: number) => Math.floor(next() * below),
    pick: <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)]!,
  };
}
type Random = ReturnType<typeof randomOf>;

/** A random schema, with and without its marks, and a value of it. */
export interface Case {
  readonly schema: (marked: boolean) => Schema.Top;
  /** As `execute` returns it: with getters, prototypes and class instances. */
  readonly value: unknown;
  /** Every text in it, decoded and encoded. */
  readonly texts: string[];
  /** The texts at marked places. */
  readonly secret: string[];
  /** Public texts that may go with a secret: what is marked with them, or a container that holds a mark. */
  readonly mayGo: string[];
  /** Whether an app may refuse it at startup. */
  readonly mayRefuse: boolean;
}

/** Marked by the same constant wherever it is used. */
const Shared = Brick.Sensitive(Schema.String);
const SharedPlain = Schema.String;

const upper = SchemaTransformation.transform<string, string>({
  decode: (text) => text.toUpperCase(),
  encode: (text) => text.toLowerCase(),
});

/** What `keyed` needs to encode: the app's layer has it. */
export class Cipher extends Context.Service<
  Cipher,
  { readonly turn: (text: string) => string }
>()("test/Cipher") {}
export const cipher = Layer.succeed(Cipher)({
  turn: (text) =>
    text === text.toUpperCase() ? text.toLowerCase() : text.toUpperCase(),
});

/** As `upper`, but its answer comes later. */
const later = SchemaTransformation.transformEffect<string, string>({
  decode: (text) => Effect.as(Effect.sleep(0), text.toUpperCase()),
  encode: (text) => Effect.as(Effect.sleep(0), text.toLowerCase()),
});
const turned = (text: string) =>
  Effect.map(Effect.service(Cipher), ({ turn }) => turn(text));
/** As `upper`, with a service. */
const keyed = SchemaTransformation.transformEffect<
  string,
  string,
  Cipher,
  Cipher
>({ decode: turned, encode: turned });

export function randomCase(random: Random): Case {
  let ids = 0;
  const text = (kind: string) =>
    `${kind}${ids++}q${random.int(1e9).toString(36).padStart(6, "0")}`;
  const plain = (
    schema: Schema.Top,
    value: unknown,
    texts: string[] = [],
  ): Case => ({
    schema: () => schema,
    value,
    texts,
    secret: [],
    mayGo: [],
    mayRefuse: false,
  });
  const together = (parts: Case[]) => ({
    texts: parts.flatMap((part) => part.texts),
    secret: parts.flatMap((part) => part.secret),
    mayGo: parts.flatMap((part) => part.mayGo),
    mayRefuse: parts.some((part) => part.mayRefuse),
  });
  const mark = (part: Case): Case => ({
    ...part,
    schema: (marked) =>
      marked ? Brick.Sensitive(part.schema(false) as any) : part.schema(false),
    secret: part.texts,
    mayGo: part.texts,
    mayRefuse: false,
  });

  const leaf = (): Case => {
    const held = text("leaf");
    switch (random.int(12)) {
      case 5:
      case 6:
        return plain(
          Schema.String.pipe(
            Schema.decodeTo(Schema.String, random.pick([later, keyed]) as any),
          ) as any,
          held.toUpperCase(),
          [held, held.toUpperCase()],
        );
      case 7:
        return plain(
          Schema.String.check(Schema.isMinLength(4)).pipe(Schema.brand("Id")),
          held,
          [held],
        );
      case 0:
        return plain(Schema.String.check(Schema.isMinLength(4)), held, [held]);
      case 1:
        return plain(
          Schema.String.pipe(Schema.decodeTo(Schema.String, upper)),
          held.toUpperCase(),
          [held, held.toUpperCase()],
        );
      case 2: {
        const at = new Date(1e11 + random.int(1e9) * 1000);
        return plain(Schema.Date, at, [at.toISOString()]);
      }
      case 3:
        return plain(Schema.Boolean, random.chance(0.5));
      case 4:
        return plain(Schema.Int, random.int(100));
      default:
        return plain(Schema.String, held, [held]);
    }
  };

  /** The object as a handler may return it: read through a getter, a prototype or a class. */
  const disguised = (fields: Record<string, unknown>): object => {
    switch (random.int(5)) {
      case 0:
        return Object.create(fields);
      case 1: {
        const proto = {};
        for (const [key, value] of Object.entries(fields))
          Object.defineProperty(proto, key, { get: () => value });
        return Object.create(proto);
      }
      case 2:
        return Object.defineProperties(
          {},
          Object.fromEntries(
            Object.entries(fields).map(([key, value]) => [
              key,
              { get: () => value, enumerable: random.chance(0.5) },
            ]),
          ),
        );
      default:
        return fields;
    }
  };

  interface Field {
    readonly name: string;
    readonly part: Case;
    readonly optional: boolean;
    readonly present: boolean;
    readonly isMark: boolean;
    readonly shared: boolean;
  }
  const fieldsOf = (depth: number): Field[] =>
    ["a", "b", "c", "d"].slice(0, 1 + random.int(4)).map((name) => {
      const isMark = random.chance(0.35);
      const shared = random.chance(0.3);
      const optional = isMark ? random.chance(0.97) : random.chance(0.4);
      const held = text("shared");
      const inner =
        shared && !isMark
          ? plain(SharedPlain, held, [held])
          : shared
            ? {
                ...plain(SharedPlain, held, [held]),
                schema: (marked: boolean) => (marked ? Shared : SharedPlain),
                secret: [held],
                mayGo: [held],
              }
            : isMark
              ? mark(any(depth - 1))
              : any(depth - 1);
      // An optional field may stand for a container that must go as a whole.
      const part = optional ? { ...inner, mayRefuse: inner.mayRefuse } : inner;
      return {
        name,
        part: optional || !isMark ? part : { ...part, mayRefuse: true },
        optional,
        present: !optional || random.chance(0.85),
        isMark,
        shared,
      };
    });
  const shape = (fields: Field[], marked: boolean | ((f: Field) => boolean)) =>
    Object.fromEntries(
      fields.map((field) => {
        const schema = field.part.schema(
          typeof marked === "function" ? marked(field) : marked,
        );
        return [
          field.name,
          field.optional ? Schema.optionalKey(schema) : schema,
        ];
      }),
    );
  const held = (fields: Field[]) =>
    Object.fromEntries(
      fields
        .filter((field) => field.present)
        .map((field) => [field.name, field.part.value]),
    );
  const seen = (fields: Field[]) =>
    together(
      fields.map((field) =>
        field.present
          ? field.part
          : { ...field.part, texts: [], secret: [], mayGo: [] },
      ),
    );

  const struct = (depth: number): Case => {
    const fields = fieldsOf(depth);
    const marks = fields.filter((field) => field.isMark);
    const base = { value: disguised(held(fields)), ...seen(fields) };
    const struct = (marked: boolean) => Schema.Struct(shape(fields, marked));
    switch (random.int(8)) {
      // Renamed on the wire.
      case 0:
        return {
          ...base,
          schema: (marked) =>
            struct(marked).pipe(
              Schema.encodeKeys(
                Object.fromEntries(
                  fields.map(({ name }) => [name, `${name}_wire`]),
                ),
              ) as any,
            ),
        };
      // Two names swapped, so that a mark by name alone is on the wrong one.
      case 1:
        return {
          ...base,
          schema: (marked) =>
            (fields.length > 1
              ? struct(marked).pipe(
                  Schema.encodeKeys({ a: "b", b: "a" } as any) as any,
                )
              : struct(marked)) as Schema.Top,
        };
      // Decoded from a struct with the same fields, with the marks on both sides, on `to` or on some of `from`.
      case 2:
      case 3: {
        const sides = random.int(3);
        const lost =
          sides === 2 && marks.length ? random.pick(marks) : undefined;
        const from = (marked: boolean) =>
          Schema.toEncoded(
            Schema.Struct(shape(fields, sides === 1 ? false : marked)) as any,
          ) as any;
        const to = (marked: boolean) =>
          Schema.Struct(
            shape(fields, (field) => marked && field !== lost),
          ) as any;
        const others = seen(fields.filter((field) => field !== lost));
        // A mark that went with an encoding is on neither side: there is no secret then.
        const kept =
          lost &&
          Brick.hasSensitive(Schema.toEncoded(lost.part.schema(true) as any));
        return {
          ...base,
          // What `from` marks and `to` does not covers the whole struct.
          ...(lost &&
            (kept
              ? { mayRefuse: true, mayGo: base.texts }
              : { secret: others.secret, mayGo: others.mayGo })),
          schema: (marked) =>
            (from(marked) as any).pipe(Schema.decodeTo(to(marked) as any)),
        };
      }
      // A rule of the whole that needs a marked field.
      case 4: {
        const need = marks.find((field) => field.present);
        return {
          ...base,
          schema: (marked) =>
            need
              ? struct(marked).check(
                  Schema.makeFilter(
                    (value: any) => value[need.name] !== undefined,
                  ),
                )
              : struct(marked),
        };
      }
      case 5: {
        if (depth < 1) break;
        const identifier = `Made${ids++}`;
        const own = random.chance(0.4) ? fields.slice(0, 1) : fields;
        const make = (marked: boolean) => {
          class Made extends Schema.Class<Made>(identifier)(
            shape(own, marked) as any,
          ) {}
          if (own === fields) return Made;
          return class More extends Made.extend<More>(`${identifier}More`)(
            shape(fields.slice(1), marked) as any,
          ) {};
        };
        const made = new Map<boolean, any>();
        const classOf = (marked: boolean) => {
          if (!made.has(marked)) made.set(marked, make(marked));
          return made.get(marked);
        };
        const values = held(fields);
        const viaGetters = random.chance(0.4);
        return {
          ...base,
          // Both classes share an identifier, so an instance of one passes for the other.
          get value() {
            const Made = classOf(false);
            if (!viaGetters) return new Made(values, { disableChecks: true });
            const proto = Object.create(Made.prototype);
            for (const [key, value] of Object.entries(values))
              Object.defineProperty(proto, key, { get: () => value });
            return Object.create(proto);
          },
          schema: classOf,
        };
      }
      case 6: {
        if (random.chance(0.5)) break;
        return {
          ...base,
          schema: (marked) => Schema.fromJsonString(struct(marked) as any),
        };
      }
    }
    return { ...base, schema: struct };
  };

  /** A union in which the value takes one branch, told by a tag or only by a check. */
  const union = (depth: number): Case => {
    const fields = fieldsOf(depth);
    const base = seen(fields);
    const marks = fields.filter((field) => field.isMark && field.present);
    const openFields = fields.filter((field) => !field.isMark);
    if (random.chance(0.5)) {
      const tag = random.pick(["one", "two"]);
      const other = tag === "one" ? "two" : "one";
      return {
        ...base,
        value: disguised({ kind: tag, ...held(fields) }),
        schema: (marked) =>
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal(other) }),
            Schema.Struct({
              kind: Schema.Literal(tag),
              ...shape(fields, marked),
            }),
          ]),
      };
    }
    const need = marks[0];
    const never = random.chance(0.5);
    return {
      ...base,
      value: held(fields),
      schema: (marked) => {
        const whole = Schema.Struct(shape(fields, marked));
        const less = Schema.Struct(shape(openFields.slice(0, 1), marked));
        return Schema.Union([
          ...(never ? [less.check(Schema.makeFilter(() => false))] : []),
          need
            ? whole.check(
                Schema.makeFilter(
                  (value: any) => value[need.name] !== undefined,
                ),
              )
            : whole,
          less,
        ]);
      },
    };
  };

  /** A container goes as a whole when it holds a mark. */
  const container = (depth: number): Case => {
    const part = any(depth - 1);
    const key = text("key");
    const marksKey = random.chance(0.1);
    const kind = random.int(7);
    const parts = together([part]);
    const holds = part.secret.length > 0 || marksEver(part);
    const keyed = kind === 0 || kind === 5;
    const texts = keyed ? [...parts.texts, key] : parts.texts;
    const keySecret = keyed && marksKey;
    const at = (marked: boolean) =>
      keySecret && marked ? Brick.Sensitive(Schema.String) : Schema.String;
    const base = {
      texts,
      secret: keySecret ? [...parts.secret, key] : parts.secret,
      // A record loses the entry of a value that goes as a whole.
      mayGo:
        (kind !== 5 && holds) || keySecret
          ? texts
          : holds && keyed
            ? [...parts.mayGo, key]
            : parts.mayGo,
      mayRefuse: parts.mayRefuse || (kind !== 5 && holds) || keySecret,
    };
    const inner = (marked: boolean) => part.schema(marked) as any;
    switch (kind) {
      case 0:
        return {
          ...base,
          value: new Map([[key, part.value]]),
          schema: (marked) => Schema.ReadonlyMap(at(marked), inner(marked)),
        };
      case 1:
        return {
          ...base,
          value: new Set([part.value]),
          schema: (marked) => Schema.ReadonlySet(inner(marked)),
        };
      case 2:
        return {
          ...base,
          value: Option.some(part.value),
          schema: (marked) => Schema.Option(inner(marked)),
        };
      case 3:
        return {
          ...base,
          value: Chunk.make(part.value),
          schema: (marked) => Schema.Chunk(inner(marked)),
        };
      case 6:
        return {
          ...base,
          value: Exit.succeed(part.value),
          schema: (marked) =>
            Schema.Exit(inner(marked), Schema.String, Schema.String),
        };
      case 4:
        return {
          ...base,
          value: Result.succeed(part.value),
          schema: (marked) => Schema.Result(inner(marked), Schema.String),
        };
      default:
        return {
          ...base,
          value: { [key]: part.value },
          schema: (marked) => Schema.Record(at(marked), inner(marked)),
        };
    }
  };
  /** Whether a part may hold a mark though its value has no secret text there. */
  const marksEver = (part: Case) => Brick.hasSensitive(part.schema(true));

  const list = (depth: number): Case => {
    if (random.chance(0.2)) {
      const [first, middle, last] = [
        any(depth - 1),
        any(depth - 1),
        any(depth - 1),
      ];
      const count = random.int(3);
      return {
        ...together(count ? [first, middle, last] : [first, last]),
        // Fields are matched by path, and the parts after the first share one.
        ...([middle, last].some(marksEver) && {
          mayGo: [first, middle, last].flatMap((part) => part.texts),
        }),
        // A mark in an unused part may refuse the app all the same.
        mayRefuse: [first, middle, last].some(
          (part) => part.mayRefuse || marksEver(part),
        ),
        value: [
          first.value,
          ...Array.from({ length: count }, () => middle.value),
          last.value,
        ],
        schema: (marked) =>
          Schema.TupleWithRest(Schema.Tuple([first.schema(marked) as any]), [
            middle.schema(marked) as any,
            last.schema(marked) as any,
          ]),
      };
    }
    if (random.chance(0.3)) {
      const parts = [any(depth - 1), any(depth - 1)];
      return {
        ...together(parts),
        value: parts.map((part) => part.value),
        schema: (marked) =>
          Schema.Tuple(parts.map((part) => part.schema(marked)) as any),
      };
    }
    const part = any(depth - 1);
    return {
      ...together([part]),
      value: random.chance(0.8) ? [part.value, part.value] : [part.value],
      schema: (marked) => Schema.Array(part.schema(marked) as any),
    };
  };

  /** A tree, as a struct or a class. Brick refuses a mark in one. */
  const recursive = (depth: number): Case => {
    const part = any(depth - 1);
    const identifier = `Tree${ids++}`;
    const asClass = random.chance(0.5);
    const made = new Map<boolean, any>();
    const schema = (marked: boolean) => {
      if (made.has(marked)) return made.get(marked);
      const fields = {
        held: part.schema(marked) as any,
        next: Schema.optionalKey(Schema.suspend((): any => made.get(marked))),
      };
      made.set(
        marked,
        asClass
          ? class Tree extends Schema.Class<Tree>(identifier)(fields) {}
          : Schema.Struct(fields).pipe(
              Schema.encodeKeys({ held: "held_wire" }),
            ),
      );
      return made.get(marked);
    };
    const holds = marksEver(part);
    return {
      ...part,
      mayRefuse: part.mayRefuse || holds,
      mayGo: holds ? part.texts : part.mayGo,
      get value() {
        const node = (next?: object) => {
          const fields = { held: part.value, ...(next && { next }) };
          return asClass
            ? new (schema(false))(fields, { disableChecks: true })
            : fields;
        };
        return node(node());
      },
      schema,
    };
  };

  const any = (depth: number): Case => {
    if (depth <= 0) return leaf();
    switch (random.int(10)) {
      case 0:
        return leaf();
      case 9:
        return recursive(depth);
      case 1: {
        const part = any(depth - 1);
        return {
          ...part,
          value: part.value,
          schema: (marked) => Schema.NullOr(part.schema(marked) as any),
        };
      }
      case 2:
        return list(depth);
      case 3:
      case 4:
        return container(depth);
      case 5:
        return union(depth);
      default:
        return struct(depth);
    }
  };
  return struct(1 + random.int(4));
}
