import { inspect } from "node:util";
import {
  Cause,
  Context,
  Effect,
  ErrorReporter,
  Exit,
  Fiber,
  Logger,
  Option,
  Redacted,
  References,
  Schema,
  SchemaAST,
  Tracer,
} from "effect";
import type { Stage } from "./action";
import { handler } from "./handler";
import { isPlain } from "./omit-undefined";
import { detailsOf, redactedCopy, toFailure } from "./errors";
import {
  reporterMarks,
  prettyCause,
  shownCause,
  unreadable,
  withHeld,
} from "./validation-issues";
import {
  failureLog,
  reporting,
  wraps,
  type FailureLog,
  type FailurePlace,
} from "./failures";

const MARK = "brickSensitive";

/**
 * The schema, unchanged in type and validation, marked sensitive. Its value is
 * kept out of logs and error responses for the rest of the call, an output
 * field with it is removed unless `reveal` allows it, and OpenAPI marks it
 * `writeOnly`.
 *
 * @example
 * Schema.Struct({ user: Schema.String, password: Sensitive(Schema.String) })
 */
export function Sensitive<S extends Schema.Top>(schema: S): S["Rebuild"] {
  return schema.annotate({ [MARK]: true, writeOnly: true });
}

/** The annotations that mark a schema. With checks, Effect keeps an annotation on the last check it had. */
const marksOf = (ast: SchemaAST.AST): object[] =>
  [ast, ...(ast.checks ?? [])].flatMap(({ annotations }) =>
    annotations?.[MARK] === true ? [annotations] : [],
  );

type Segment = string | null | { except: string[] };

interface SensitivePath {
  segments: Segment[];
  optional: boolean;
  /** Where the mark itself is, as a JSON pointer: inside what the path names when that is a container. */
  field: string;
  /** The mark is on what the value decodes from, there. */
  encodedSide?: string | undefined;
}

interface Analysis {
  paths: SensitivePath[];
  publics: { segments: Segment[]; required: boolean }[];
  /** Where a mark sits under a `Suspend`, which the walk does not follow. */
  hidden?: string;
}

const pointer = (segments: Segment[]) =>
  segments.map((key) => `/${typeof key === "string" ? key : "*"}`).join("") ||
  "/";

/** Every node of a schema, once: a recursive one ends. `encodings` adds what each node decodes from. */
function* nodes(
  ast: SchemaAST.AST,
  encodings = false,
  seen = new Set<SchemaAST.AST>(),
): Generator<SchemaAST.AST> {
  if (seen.has(ast)) return;
  seen.add(ast);
  yield ast;
  const children: readonly SchemaAST.AST[] =
    ast._tag === "Objects"
      ? [
          ...ast.propertySignatures.map(({ type }) => type),
          ...ast.indexSignatures.flatMap(({ parameter, type }) => [
            parameter,
            type,
          ]),
        ]
      : ast._tag === "Arrays"
        ? [...ast.elements, ...ast.rest]
        : ast._tag === "Union"
          ? ast.types
          : ast._tag === "Suspend"
            ? [ast.thunk()]
            : ast._tag === "Declaration"
              ? ast.typeParameters
              : [];
  for (const child of children) yield* nodes(child, encodings, seen);
  if (encodings)
    for (const { to } of ast.encoding ?? []) yield* nodes(to, encodings, seen);
}

/** Asks `test` once of each schema: every row of an output asks again. */
const remembered = <T>(test: (ast: SchemaAST.AST) => T) => {
  const answers = new WeakMap<SchemaAST.AST, { answer: T }>();
  return (ast: SchemaAST.AST): T => {
    let known = answers.get(ast);
    if (!known) answers.set(ast, (known = { answer: test(ast) }));
    return known.answer;
  };
};

/** Whether a mark sits in `ast` or in what it decodes from. */
const touchesMark = remembered((ast) =>
  [...nodes(ast, true)].some((node) => marksOf(node).length > 0),
);

/**
 * Which decoded field each encoded field of a struct holds, for a
 * transformation that only moves fields, as `Schema.encodeKeys` does. It is
 * found by encoding a struct of tokens; nothing for any other transformation.
 */
function movedFields(
  ast: SchemaAST.AST,
  link: SchemaAST.Link,
): Map<string, string> | undefined {
  const known = moves.get(link);
  if (known) return known.moved;
  const moved = findMoved(ast, link);
  moves.set(link, { moved });
  return moved;
}

/** Found when the action is defined, so that no call runs a transformation for it. */
const moves = new WeakMap<
  SchemaAST.Link,
  { moved: Map<string, string> | undefined }
>();

function findMoved(
  ast: SchemaAST.AST,
  { transformation }: SchemaAST.Link,
): Map<string, string> | undefined {
  const struct =
    ast._tag === "Declaration" && isClass(ast) ? ast.typeParameters[0] : ast;
  if (struct?._tag !== "Objects") return undefined;
  const names = new Map<unknown, string>();
  const tokens: Record<string, unknown> = {};
  for (const { name } of struct.propertySignatures) {
    const token = Object.freeze({});
    names.set(token, String(name));
    tokens[String(name)] = token;
  }
  try {
    const encoded = Schema.encodeUnknownSync(
      Schema.make<Schema.ConstraintCodec<unknown, unknown>>(
        new SchemaAST.Unknown(undefined, undefined, [
          new SchemaAST.Link(SchemaAST.unknown, transformation),
        ]),
      ),
    )(tokens);
    if (!isPlain(encoded)) return undefined;
    const moved = new Map<string, string>();
    for (const [key, token] of Object.entries(encoded)) {
      const from = names.get(token);
      if (from === undefined) return undefined;
      moved.set(key, from);
    }
    return moved.size === names.size ? moved : undefined;
  } catch {
    return undefined;
  }
}

const covers = (whole: Segment[], part: Segment[]): boolean =>
  whole.length <= part.length &&
  whole.every((segment, index) => {
    const other = part[index]!;
    return typeof other === "string"
      ? admits(segment, other)
      : segment === null || JSON.stringify(segment) === JSON.stringify(other);
  });

/** The schema of one item of a list of `length`: what follows the first of `rest` is the end of the list. */
function itemAt(
  { elements, rest }: SchemaAST.Arrays,
  index: number,
  length: number,
): SchemaAST.AST {
  const fromEnd = index - (length - (rest.length - 1));
  return elements[index] ?? (fromEnd >= 0 ? rest[fromEnd + 1] : rest[0])!;
}

/** The schemas a path goes through next: a union may have one in each branch. */
function childrenAt(ast: SchemaAST.AST, segment: Segment): SchemaAST.AST[] {
  if (ast._tag === "Union")
    return ast.types.flatMap((type) => childrenAt(type, segment));
  if (ast._tag === "Declaration" && isClass(ast))
    return childrenAt(ast.typeParameters[0]!, segment);
  if (ast._tag === "Objects")
    return ast.propertySignatures.some(({ name }) => String(name) === segment)
      ? ast.propertySignatures
          .filter(({ name }) => String(name) === segment)
          .map(({ type }) => type)
      : ast.indexSignatures.map(({ type }) => type);
  if (ast._tag === "Arrays")
    return typeof segment === "string"
      ? [ast.elements[Number(segment)] ?? ast.rest[0]].filter(
          (item) => item !== undefined,
        )
      : [...ast.rest];
  return [];
}

/** Where a place in the decoded value sits once the parts of `ast` are encoded; the nearest place around it, when an encoding has no such place. */
const encodedParts = (ast: SchemaAST.AST, path: Segment[]): Segment[][] => {
  const [first, ...rest] = path;
  if (first === undefined) return [[]];
  // A class hands its fields on decoded: the struct it wraps encodes them.
  if (ast._tag === "Declaration" && isClass(ast)) return [path];
  if (ast._tag === "Union") {
    const branches = ast.types.filter((type) => childrenAt(type, first).length);
    return branches.length
      ? branches.flatMap((type) => encodedPlace(type, path))
      : [[]];
  }
  const children = childrenAt(ast, first);
  return children.length
    ? children.flatMap((child) =>
        encodedPlace(child, rest).map((inner) => [first, ...inner]),
      )
    : [[]];
};

/** `encodedParts`, and then through the encoding of `ast` itself. */
const encodedPlace = (ast: SchemaAST.AST, path: Segment[]): Segment[][] => {
  let places = encodedParts(ast, path);
  let decoded = ast;
  for (const link of ast.encoding ?? []) {
    const moved = movedFields(decoded, link);
    const names = new Map([...(moved ?? [])].map(([to, from]) => [from, to]));
    places = places.flatMap(([first, ...rest]) =>
      first === undefined
        ? [[]]
        : encodedPlace(link.to, [
            typeof first === "string" ? (names.get(first) ?? first) : first,
            ...rest,
          ]),
    );
    decoded = link.to;
  }
  return places;
};

/**
 * Where what `ast` decodes from has a mark that `ast` does not have at the same
 * place, as a JSON pointer. The decoded value may hold that secret anywhere, so
 * all of it is as secret.
 */
const uncovered = remembered((ast): string | undefined => {
  if (!ast.encoding || !touchesMark(ast)) return undefined;
  const inside: Analysis = { paths: [], publics: [] };
  collectInside(ast, [], false, inside);
  let above = inside.paths.flatMap(({ segments }) =>
    encodedParts(ast, segments),
  );
  let { hidden } = inside;
  let decoded = ast;
  for (const link of ast.encoding) {
    const below = analyze(link.to);
    const moved = movedFields(decoded, link);
    for (const { segments, field } of below.paths) {
      const [first, ...rest] = segments;
      const here =
        typeof first === "string" && moved
          ? [moved.get(first) ?? first, ...rest]
          : segments;
      if (!above.some((path) => covers(path, here))) return field;
    }
    if (below.hidden !== undefined && hidden === undefined) return below.hidden;
    above = below.paths.flatMap(({ segments }) =>
      encodedParts(link.to, segments),
    );
    hidden = below.hidden;
    decoded = link.to;
  }
  return undefined;
});

/** Whether a transformation that may do anything writes the struct around a place. */
const mayRewrite = (ast: SchemaAST.AST, path: Segment[]): boolean => {
  const [first, ...rest] = path;
  if (first === undefined) return false;
  const own =
    ast._tag === "Objects" || (ast._tag === "Declaration" && isClass(ast));
  return (
    (ast.encoding ?? []).some(
      (link) => (own && !movedFields(ast, link)) || mayRewrite(link.to, path),
    ) ||
    (ast._tag === "Union"
      ? ast.types.some((type) => mayRewrite(type, path))
      : childrenAt(ast, first).some((child) => mayRewrite(child, rest)))
  );
};

/** Where on the wire such a transformation may write a marked field again, from the fields that are left. */
const rewrittenPlaces = (ast: SchemaAST.AST, path: Segment[]): Segment[][] =>
  mayRewrite(ast, path)
    ? encodedPlace(ast, path).filter((place) => place.length === path.length)
    : [];

const isMarked = (ast: SchemaAST.AST): boolean =>
  marksOf(ast).length > 0 || uncovered(ast) !== undefined;

/** Whether a schema or anything in it is marked. */
const holdsMark = remembered((ast) => [...nodes(ast)].some(isMarked));

/** A `Schema.Class`, whose instance has the fields of the struct it wraps. */
const isClass = (ast: SchemaAST.Declaration): boolean =>
  ast.annotations?.["~constructor"] !== undefined;

function collect(
  ast: SchemaAST.AST,
  segments: Segment[],
  optional: boolean,
  walk: Analysis,
): void {
  if (isMarked(ast)) {
    walk.paths.push({
      segments,
      optional,
      field: pointer(segments),
      encodedSide: marksOf(ast).length ? undefined : uncovered(ast),
    });
    return;
  }
  collectInside(ast, segments, optional, walk);
}

/** `collect`, for a schema that is not marked itself. */
function collectInside(
  ast: SchemaAST.AST,
  segments: Segment[],
  optional: boolean,
  walk: Analysis,
): void {
  if (ast._tag === "Suspend") {
    if (touchesMark(ast)) walk.hidden ??= pointer(segments);
    return;
  }
  if (ast._tag === "Union") {
    for (const branch of ast.types) collect(branch, segments, optional, walk);
    return;
  }
  if (ast._tag === "Declaration") {
    if (isClass(ast))
      for (const part of ast.typeParameters)
        collect(part, segments, optional, walk);
    else {
      // No path leads into a Map, a Set or an Option, so the output loses all of one that holds a mark.
      const inside: Analysis = { paths: [], publics: [] };
      for (const part of ast.typeParameters)
        collect(part, [...segments, null], false, inside);
      const field = inside.paths[0]?.field ?? inside.hidden;
      if (field !== undefined) walk.paths.push({ segments, optional, field });
    }
    return;
  }
  if (ast._tag === "Objects") {
    // A path names a value, not a key, so a marked key marks the whole record.
    if (ast.indexSignatures.some(({ parameter }) => holdsMark(parameter))) {
      walk.paths.push({
        segments,
        optional,
        field: pointer([...segments, null]),
      });
      return;
    }
    const declared = ast.propertySignatures.map(({ name }) => String(name));
    for (const { name, type } of ast.propertySignatures) {
      const here = [...segments, String(name)];
      const absentable = type.context?.isOptional === true;
      if (!isMarked(type))
        walk.publics.push({ segments: here, required: !absentable });
      collect(type, here, absentable, walk);
    }
    for (const { type } of ast.indexSignatures)
      collect(
        type,
        [...segments, declared.length ? { except: declared } : null],
        true,
        walk,
      );
    return;
  }
  if (ast._tag === "Arrays") {
    const items: [SchemaAST.AST, Segment][] = [
      ...ast.elements.map((item, index): [SchemaAST.AST, Segment] => [
        item,
        String(index),
      ]),
      ...ast.rest.map((item): [SchemaAST.AST, Segment] => [item, null]),
    ];
    for (const [item, segment] of items) {
      if (!isMarked(item))
        walk.publics.push({ segments: [...segments, segment], required: true });
      collect(item, [...segments, segment], false, walk);
    }
  }
}

const analyses = new WeakMap<SchemaAST.AST, Analysis>();
function analyze(ast: SchemaAST.AST): Analysis {
  let analysis = analyses.get(ast);
  if (!analysis) {
    analysis = { paths: [], publics: [] };
    collect(ast, [], false, analysis);
    analyses.set(ast, analysis);
  }
  return analysis;
}

/**
 * Where a schema marks a field `Sensitive`, as a JSON pointer, or `undefined`
 * when it marks none. A mark under a `Suspend` is reported at the suspend.
 */
export function sensitivePointer(schema: {
  readonly ast: SchemaAST.AST;
}): string | undefined {
  const { paths, hidden } = analyze(schema.ast);
  return paths[0]?.field ?? hidden;
}

/** Throws when a schema of a socket marks a value: nothing there would hide it. */
export function refuseInSocket(
  what: string,
  schema: { readonly ast: SchemaAST.AST },
): void {
  const at = sensitivePointer(schema);
  if (at)
    throw new Error(
      `${what} marks '${at}' Sensitive, which sockets do not support yet: the value would be sent and logged as it is. Carry an id and load the secret with an action`,
    );
}

/** Whether any part of a schema is marked `Sensitive`. */
export const hasSensitive = (schema: unknown): boolean =>
  Schema.isSchema(schema) && sensitivePointer(schema) !== undefined;

const admits = (segment: Segment, key: string): boolean =>
  segment === null ||
  (typeof segment === "string"
    ? segment === key
    : !segment.except.includes(key));

const overlap = (a: Segment, b: Segment): boolean =>
  typeof a === "string"
    ? admits(b, a)
    : typeof b === "string"
      ? admits(a, b)
      : true;

const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

/** A field that `found` names, as the keys to it, and back. */
const segmentsOf = (field: string): string[] =>
  field
    .split("/")
    .slice(1)
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
const pathOf = (keys: Segment[]): string =>
  keys.map((key) => `/${escape(String(key))}`).join("");

const keysAt = (value: object, segment: Segment): string[] =>
  segment === null
    ? Object.keys(value)
    : typeof segment === "object"
      ? Object.keys(value).filter((key) => !segment.except.includes(key))
      : Object.hasOwn(value, segment)
        ? [segment]
        : [];

function* found(
  value: any,
  segments: Segment[],
  index = 0,
  at = "",
): Generator<[parent: any, key: string, field: string]> {
  if (value === null || typeof value !== "object") return;
  for (const key of keysAt(value, segments[index]!)) {
    const field = `${at}/${escape(key)}`;
    if (index === segments.length - 1) yield [value, key, field];
    else yield* found(value[key], segments, index + 1, field);
  }
}

const shallowCopy = (value: object): any =>
  Array.isArray(value) ? [...value] : { ...value };

function omit(
  value: any,
  segments: Segment[],
  hidden: Set<string>,
  index = 0,
  at = "",
): unknown {
  if (value === null || typeof value !== "object") return value;
  let copy: any;
  for (const key of keysAt(value, segments[index]!)) {
    const field = `${at}/${escape(key)}`;
    if (index === segments.length - 1) {
      if (!hidden.has(field)) continue;
      copy ??= shallowCopy(value);
      delete copy[key];
    } else {
      const next = omit(value[key], segments, hidden, index + 1, field);
      if (next === value[key]) continue;
      copy ??= shallowCopy(value);
      copy[key] = next;
    }
  }
  return copy ?? value;
}

/**
 * Whether the call may see a sensitive output field: `true` for every one, or
 * an Effect (or a generator that yields them) per field, given its JSON
 * pointer. Anything but `true`, and a failure, removes the field.
 */
export type Reveal<TInput = unknown, TCtx = any> =
  | boolean
  | ((args: {
      field: string;
      input: TInput;
      ctx: TCtx;
    }) =>
      | Effect.Effect<boolean, any, never>
      | Generator<Effect.Effect<any, any, never>, boolean, never>);

/** Throws when the output could not lose its sensitive fields without breaking its schema. */
function checkOutput(
  owner: string,
  output: Analysis,
  reveal: Reveal<any> | undefined,
): void {
  if (reveal === true) return;
  for (const path of output.paths) {
    const at = pointer(path.segments);
    const { field } = path;
    if (!path.optional)
      throw new Error(
        `${owner}: sensitive output field '${field}' ${field === at ? "" : `is inside '${at}', which `}is removed unless \`reveal\` allows it, so the schema must let it be absent: ${
          path.segments.length
            ? `make ${field === at ? "it" : `'${at}'`} optional in every union branch; an array item cannot be absent`
            : "the output itself cannot be, so return a struct with it in an optional field"
        }${field === at ? "" : ". To remove only the field, return an array of rows in which it is optional"}${path.encodedSide === undefined ? "" : `. What it decodes from marks '${path.encodedSide}', which the decoded schema does not: mark the field there too, under the same name (rename one with \`Schema.encodeKeys\`), to remove only that`} (or set \`reveal: true\`)`,
      );
    const exact = JSON.stringify(path.segments);
    const hit = output.publics.find(
      ({ segments, required }) =>
        segments.length === path.segments.length &&
        segments.every((segment, index) =>
          overlap(segment, path.segments[index]!),
        ) &&
        (required || JSON.stringify(segments) !== exact),
    );
    if (hit)
      throw new Error(
        `${owner}: sensitive output field '${at}' is removed unless \`reveal\` allows it, and that path also matches the unmarked field '${pointer(hit.segments)}', which would be removed with it; give the secret a name of its own (or set \`reveal: true\`)`,
      );
  }
}

const MIN_REDACTED_LENGTH = 8;
const MIN_REDACTED_DIGITS = 4;
const MAX_REDACTED_VALUES = 10_000;
const MAX_WALKED_ENTRIES = 100;
const REDACTED = "[REDACTED]";
const WITHHELD = "[REDACTED: too many sensitive values in this call]";
const LEAF_DEPTH = 5;
/** How many `reveal` checks of one call run at once: a list of rows is not one round trip each. */
const REVEAL_CONCURRENCY = 10;

/** The secrets of one call, which its logs and errors have replaced with `[REDACTED]`. */
export interface Redactions {
  readonly values: Set<string>;
  count: number;
  sorted?: string[] | undefined;
  full?: boolean;
}

/** The redactions of the running call; nothing outside a call with sensitive fields. */
export const Redactions = Context.Reference<Redactions | undefined>(
  "@brickkit/core/Redactions",
  { defaultValue: () => undefined },
);

let warned = false;

function add(set: Redactions, value: string): void {
  if (set.values.has(value)) return;
  if (set.count >= MAX_REDACTED_VALUES) {
    if (!warned)
      console.warn(
        `[brick] A call's redaction set reached ${MAX_REDACTED_VALUES} values, so its log lines are now withheld. Bound an input's sensitive records and arrays with a length check.`,
      );
    warned = true;
    set.full = true;
    return;
  }
  set.count++;
  set.values.add(value);
  set.values.add(JSON.stringify(value).slice(1, -1));
  set.sorted = undefined;
}

const longNumber = (value: number | bigint) =>
  String(value).replace(/\D/g, "").length >= MIN_REDACTED_DIGITS;

/**
 * Adds every secret in `value`. A key of a plain object is one when the schema
 * has `names` and the key is not among them: a record's, not a struct's.
 * `encoded` leaves out short strings, which may be tags the encoding added.
 */
function register(
  set: Redactions,
  value: unknown,
  { names, encoded }: { names?: ReadonlySet<string>; encoded?: boolean } = {},
): void {
  const seen = new Set<object>();
  /** A string that says little when it is short: a key, a tag, a few bytes. */
  const long = (value: unknown) => {
    if (typeof value !== "string") visit(value);
    else if (value.length >= MIN_REDACTED_LENGTH) add(set, value);
  };
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (encoded) long(value);
      else if (value) add(set, value);
      // The parts of a text that holds JSON: a key file, or what `Schema.fromJsonString` writes.
      if (/^\s*[{[]/.test(value))
        try {
          register(set, JSON.parse(value), {
            ...(names && { names }),
            encoded: true,
          });
        } catch {
          // A text that only starts like JSON.
        }
    } else if (typeof value === "number" || typeof value === "bigint") {
      if (longNumber(value)) add(set, String(value));
    } else if (value && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      if (Redacted.isRedacted(value)) visit(revealed(value));
      else if (value instanceof Date) dateForms(value).forEach(visit);
      else if (value instanceof URL) {
        visit(value.href);
        visit(value.password);
        long(value.pathname);
        long(value.search);
      } else if (value instanceof RegExp) visit(value.source);
      else if (value instanceof Uint8Array) {
        const bytes = Buffer.from(value);
        for (const form of ["utf8", "base64", "base64url", "hex"] as const)
          long(bytes.toString(form));
      } else if (value instanceof Map)
        for (const [name, child] of value) {
          long(name);
          visit(child);
        }
      else if (value instanceof Set) value.forEach(visit);
      else
        for (const [name, child] of Object.entries(value)) {
          if (names && !names.has(name) && isPlain(value)) long(name);
          visit(child);
        }
    }
  };
  visit(value);
}

/** What a `Redacted` holds; nothing once it was wiped. */
const revealed = (value: Redacted.Redacted<unknown>): unknown => {
  try {
    return Redacted.value(value);
  } catch {
    return undefined;
  }
};

/** A date as `JSON.stringify`, `String`, `toUTCString` and `getTime` write it. */
const dateForms = (date: Date): (string | number)[] =>
  Number.isNaN(date.getTime())
    ? []
    : [date.toISOString(), String(date), date.toUTCString(), date.getTime()];

interface Secret {
  /** The property names the schema itself declares, when it also has keys of its own (a record). */
  readonly names?: ReadonlySet<string>;
  /** Nothing when the value is its own encoded form. */
  readonly encode?: (value: unknown) => Effect.Effect<unknown, unknown>;
}

const secrets = new WeakMap<SchemaAST.AST, Secret>();
function secretOf(ast: SchemaAST.AST): Secret {
  let secret = secrets.get(ast);
  if (!secret) {
    const codec = Schema.toCodecJson(
      Schema.make<Schema.ConstraintCodec<unknown, unknown>>(ast),
    );
    const names = new Set<string>();
    let record = false;
    for (const side of [ast, SchemaAST.toEncoded(codec.ast)])
      for (const node of nodes(side))
        if (node._tag === "Objects") {
          record ||= node.indexSignatures.length > 0;
          for (const { name } of node.propertySignatures)
            names.add(String(name));
        }
    secret = {
      ...(record && { names }),
      ...([...nodes(codec.ast)].some((node) => node.encoding) && {
        encode: Schema.encodeUnknownEffect(codec),
      }),
    };
    secrets.set(ast, secret);
  }
  return secret;
}

/** What a container such as a Map holds, as its codec lays it out, with the schema of that. */
function layoutOf(ast: SchemaAST.Declaration) {
  const link = ast.annotations?.toCodecJson ?? ast.annotations?.toCodec;
  const encoding: SchemaAST.Link | undefined =
    typeof link === "function"
      ? link(ast.typeParameters.map((part) => Schema.make(part)))
      : undefined;
  if (!encoding) return undefined;
  const { typeParameters, run, annotations } = ast;
  // `toType` keeps what it holds decoded: only the container is laid out.
  const layout = new SchemaAST.Link(
    SchemaAST.toType(encoding.to),
    encoding.transformation,
  );
  return {
    ast: encoding.to,
    of: Schema.encodeUnknownEffect(
      Schema.make<Schema.ConstraintCodec<unknown, unknown>>(
        new SchemaAST.Declaration(
          typeParameters.map(SchemaAST.toType),
          run,
          annotations,
          undefined,
          [layout],
        ),
      ),
    ),
  };
}

/** Adds the parts of `value` that `ast` marks. What it returns adds the rest: what a codec has to write first. */
function registerParts(
  set: Redactions,
  ast: SchemaAST.AST,
  value: unknown,
  later: Effect.Effect<void>[] = [],
): Effect.Effect<void>[] {
  if (value === undefined || !holdsMark(ast)) return later;
  const all = () => {
    const { encode, ...keys } = secretOf(ast);
    register(set, value, keys);
    if (encode)
      later.push(
        Effect.suspend(() => encode(value)).pipe(
          Effect.map((form) => register(set, form, { ...keys, encoded: true })),
          // A value with no encoded form has none to hide.
          Effect.catchCause(() => Effect.void),
        ),
      );
  };
  if (isMarked(ast)) all();
  else if (ast._tag === "Union")
    for (const branch of ast.types) registerParts(set, branch, value, later);
  else if (ast._tag === "Suspend")
    registerParts(set, ast.thunk(), value, later);
  else if (ast._tag === "Declaration" && isClass(ast))
    for (const part of ast.typeParameters)
      registerParts(set, part, value, later);
  else if (ast._tag === "Declaration") {
    const layout = layoutOf(ast);
    if (layout)
      later.push(
        Effect.suspend(() => layout.of(value)).pipe(
          Effect.flatMap((parts) => registerMarked(set, layout.ast, parts)),
          Effect.catchCause(() => Effect.sync(all)),
        ),
      );
    else all();
  } else if (value === null || typeof value !== "object") return later;
  else if (ast._tag === "Objects") {
    const fields = value as Record<string, unknown>;
    for (const { name, type } of ast.propertySignatures)
      registerParts(set, type, fields[name as string], later);
    const names = new Set(ast.propertySignatures.map(({ name }) => name));
    for (const { parameter, type } of ast.indexSignatures)
      if (holdsMark(parameter) || holdsMark(type))
        for (const key of Object.keys(fields))
          if (!names.has(key)) {
            if (holdsMark(parameter)) add(set, key);
            registerParts(set, type, fields[key], later);
          }
  } else if (ast._tag === "Arrays" && Array.isArray(value))
    for (const [index, item] of value.entries())
      registerParts(set, itemAt(ast, index, value.length), item, later);
  return later;
}

const registerMarked = (
  set: Redactions,
  ast: SchemaAST.AST,
  value: unknown,
): Effect.Effect<void> =>
  Effect.suspend(() =>
    Effect.forEach(registerParts(set, ast, value), (rest) => rest, {
      discard: true,
    }),
  );

/** Whether what a marked output encodes to has checks, which only its whole value can be asked. */
export const checksEncoded = remembered((ast) => {
  const decoded = new Set(nodes(ast));
  return [...nodes(ast, true)].some(
    (node) => !decoded.has(node) && node.checks !== undefined,
  );
});

/** Whether a check may decide which branch a value takes in a union somewhere in `ast`. */
const checksBranch = remembered((ast) =>
  [...nodes(ast, true)].some(
    (node) =>
      node._tag === "Union" &&
      [...nodes(node, true)].some(({ checks }) => checks !== undefined),
  ),
);

/** `ast` without checks, and with another encoding. */
function recoded(
  ast: SchemaAST.AST,
  encoding: SchemaAST.Encoding | undefined,
): SchemaAST.AST {
  const { annotations, context } = ast;
  switch (ast._tag) {
    case "Objects":
      return new SchemaAST.Objects(
        ast.propertySignatures,
        ast.indexSignatures,
        annotations,
        undefined,
        encoding,
        context,
      );
    case "Arrays":
      return new SchemaAST.Arrays(
        ast.isMutable,
        ast.elements,
        ast.rest,
        annotations,
        undefined,
        encoding,
        context,
      );
    case "Union":
      return new SchemaAST.Union(
        ast.types,
        ast.options,
        annotations,
        undefined,
        encoding,
        context,
      );
    default:
      return ast;
  }
}

const encoderOf = remembered((ast) =>
  Schema.encodeUnknownEffect(
    Schema.toCodecJson(
      Schema.make<Schema.ConstraintCodec<unknown, unknown>>(ast),
    ),
  ),
);

const typeCheckOf = remembered((ast) =>
  Schema.decodeUnknownEffect(
    Schema.make<Schema.ConstraintCodec<unknown, unknown>>(
      SchemaAST.toType(ast),
    ),
  ),
);

const succeeds = <A, E, R>(coding: Effect.Effect<A, E, R>) =>
  Effect.match(coding, { onSuccess: () => true, onFailure: () => false });

/** The branches of a union that a value fits, before anything encodes it. */
const fitting = (union: SchemaAST.Union, value: unknown) =>
  Effect.filter(union.types, (branch) => succeeds(typeCheckOf(branch)(value)));

/** The branch of a union that a value takes when it is encoded. It encodes the value only to tell two that fit apart. */
const taken = (union: SchemaAST.Union, value: unknown) =>
  Effect.gen(function* () {
    const branches = yield* fitting(union, value);
    if (branches.length > 1)
      for (const branch of branches)
        if (yield* succeeds(encoderOf(branch)(value))) return branch;
    return branches[0];
  });

/** What `value` is one encoding further, decoded there. */
const encodedOnce = (
  ast: SchemaAST.AST,
  { to, transformation }: SchemaAST.Link,
  value: unknown,
) =>
  Schema.encodeUnknownEffect(
    Schema.make<Schema.ConstraintCodec<unknown, unknown>>(
      recoded(ast, [new SchemaAST.Link(SchemaAST.toType(to), transformation)]),
    ),
  )(value);

/**
 * `ast` for a value that passed its checks and then lost its sensitive fields:
 * what held one is not checked again. With `whole`, the value before that, each
 * union is cut to the branch it took. `from` is the side it encodes to, where a
 * check may need a removed field with no mark to tell.
 */
const relax = (
  ast: SchemaAST.AST,
  from: boolean,
  whole?: { readonly value: unknown },
): Effect.Effect<SchemaAST.AST, Schema.SchemaError> =>
  Effect.gen(function* () {
    if (isMarked(ast) || (!from && !touchesMark(ast))) return ast;
    const { value } = whole ?? {};
    const at = (part: SchemaAST.AST, held: unknown) =>
      whole && held !== undefined && checksBranch(part)
        ? relax(part, from, { value: held })
        : Effect.sync(() => (from ? relaxedFrom : relaxed)(part));
    // What is left of a class instance is no instance: it encodes as the struct the class wraps.
    if (ast._tag === "Declaration") {
      if (!isClass(ast) || !ast.encoding) return ast;
      const [struct, ...links] = ast.encoding;
      return new SchemaAST.Union(
        [yield* at(struct.to, value)],
        undefined,
        undefined,
        undefined,
        links.length ? (links as unknown as SchemaAST.Encoding) : undefined,
        ast.context,
      );
    }
    const links: SchemaAST.Link[] = [];
    for (const [index, link] of (ast.encoding ?? []).entries())
      links.push(
        new SchemaAST.Link(
          whole && index === 0 && checksBranch(link.to)
            ? yield* relax(link.to, true, {
                value: yield* encodedOnce(ast, link, value),
              })
            : relaxedFrom(link.to),
          link.transformation,
        ),
      );
    const encoding = links.length
      ? (links as unknown as SchemaAST.Encoding)
      : undefined;
    const held = (key: PropertyKey) =>
      (value as Record<PropertyKey, unknown> | null | undefined)?.[key];
    if (ast._tag === "Objects") {
      // Each key of a record may take a branch of its own.
      const spread =
        whole && value !== null && typeof value === "object"
          ? ast.indexSignatures.filter(
              ({ parameter, type }) =>
                checksBranch(type) && !parameter.encoding,
            )
          : [];
      const names = new Set(
        ast.propertySignatures.map(({ name }) => String(name)),
      );
      const fields: SchemaAST.PropertySignature[] = [];
      for (const { name, type } of ast.propertySignatures)
        fields.push(
          new SchemaAST.PropertySignature(name, yield* at(type, held(name))),
        );
      for (const { type } of spread)
        for (const key of Object.keys(value as object))
          if (!names.has(key))
            fields.push(
              new SchemaAST.PropertySignature(
                key,
                Schema.optionalKey(Schema.make(yield* at(type, held(key)))).ast,
              ),
            );
      const others: SchemaAST.IndexSignature[] = [];
      for (const index of ast.indexSignatures)
        if (!spread.includes(index))
          others.push(
            new SchemaAST.IndexSignature(
              index.parameter,
              yield* at(index.type, undefined),
            ),
          );
      return recoded(
        new SchemaAST.Objects(
          fields,
          others,
          ast.annotations,
          undefined,
          undefined,
          ast.context,
        ),
        encoding,
      );
    }
    if (ast._tag === "Arrays") {
      const all = whole && Array.isArray(value) ? value : undefined;
      const elements = yield* Effect.forEach(
        all ?? ast.elements,
        (item, index) =>
          all
            ? at(itemAt(ast, index, all.length), item)
            : at(ast.elements[index]!, undefined),
      );
      const rest = all
        ? []
        : yield* Effect.forEach(ast.rest, (item) => at(item, undefined));
      return recoded(
        new SchemaAST.Arrays(
          ast.isMutable,
          elements,
          rest,
          ast.annotations,
          undefined,
          undefined,
          ast.context,
        ),
        encoding,
      );
    }
    if (ast._tag === "Union") {
      const branch = whole && (yield* taken(ast, value));
      return recoded(
        new SchemaAST.Union(
          branch
            ? [yield* at(branch, value)]
            : yield* Effect.forEach(ast.types, (type) => at(type, undefined)),
          ast.options,
          ast.annotations,
          undefined,
          undefined,
          ast.context,
        ),
        encoding,
      );
    }
    return ast;
  }) as Effect.Effect<SchemaAST.AST, Schema.SchemaError>;

// Without a value `relax` only builds a schema, so it runs none and cannot wait.
const relaxed: (ast: SchemaAST.AST) => SchemaAST.AST = remembered(
  (ast): SchemaAST.AST => Effect.runSync(relax(ast, false)),
);
const relaxedFrom: (ast: SchemaAST.AST) => SchemaAST.AST = remembered(
  (ast): SchemaAST.AST => Effect.runSync(relax(ast, true)),
);

/** Whether a class in `ast` may lose a field. */
const marksClass = remembered((ast) =>
  [...nodes(ast)].some(
    (node) => node._tag === "Declaration" && isClass(node) && holdsMark(node),
  ),
);

/** `value`, with each class instance that may lose a field as its plain fields: a class may compute one, which no copy could lose. */
const exposed = (
  ast: SchemaAST.AST,
  value: unknown,
  /** Inside a class, whose instance comes as `execute` made it: the check rebuilt none of its parts. */
  inClass = false,
): Effect.Effect<unknown> =>
  Effect.gen(function* () {
    if (
      value === null ||
      typeof value !== "object" ||
      !(inClass ? holdsMark : marksClass)(ast) ||
      isMarked(ast)
    )
      return value;
    if (ast._tag === "Union") {
      const [branch] = yield* fitting(ast, value);
      return branch ? yield* exposed(branch, value, inClass) : value;
    }
    if (ast._tag === "Arrays")
      return yield* Effect.forEach(value as unknown[], (item, index) =>
        exposed(itemAt(ast, index, (value as unknown[]).length), item, inClass),
      );
    const struct =
      ast._tag === "Declaration" && isClass(ast) ? ast.typeParameters[0]! : ast;
    if (struct._tag !== "Objects") return value;
    const inside = inClass || struct !== ast;
    const fields = value as Record<string, unknown>;
    const plain: Record<string, unknown> = struct === ast ? { ...fields } : {};
    for (const { name, type } of struct.propertySignatures)
      if (name in fields)
        plain[name as string] = yield* exposed(
          type,
          fields[name as string],
          inside,
        );
    const names = new Set(struct.propertySignatures.map(({ name }) => name));
    for (const { type } of struct.indexSignatures)
      for (const key of Object.keys(fields))
        if (!names.has(key))
          plain[key] = yield* exposed(type, fields[key], inside);
    return plain;
  }) as Effect.Effect<unknown>;

/** Encodes `left`, which is `whole` without its sensitive fields: each union takes the branch that `whole` takes. `refuse` gets the schema that ran, too. */
export const encodeLeft = <E>(
  ast: SchemaAST.AST,
  whole: unknown,
  left: unknown,
  refuse: (error: Schema.SchemaError, ran: SchemaAST.AST) => E,
): Effect.Effect<unknown, E> =>
  Effect.gen(function* () {
    const rest = checksBranch(ast)
      ? yield* Effect.mapError(
          relax(ast, false, { value: whole }),
          (error: Schema.SchemaError) => refuse(error, ast),
        )
      : relaxed(ast);
    return yield* Effect.mapError(
      encoderOf(rest)(left) as Effect.Effect<unknown, Schema.SchemaError>,
      (error) =>
        refuse(
          error,
          SchemaAST.flip(Schema.toCodecJson(Schema.make(rest)).ast),
        ),
    );
  });

/**
 * Keep a secret out of what the rest of the call logs: its log lines and its
 * error responses replace it with `[REDACTED]`. Call it as soon as `execute`
 * loads a secret, before it can be logged. It takes each string and number in
 * the value, also in a `Map` (keys too), `Set`, `Redacted`, `URL`, `Date` or
 * bytes: booleans, and numbers under 4 digits, are left out, and so are the
 * keys of an object. Outside a call with sensitive fields it does nothing.
 *
 * @example
 * const key = yield* loadKey(input.id);
 * yield* redact(key);
 */
export const redact = (value: unknown): Effect.Effect<void> =>
  Effect.map(Effect.service(Redactions), (set) => {
    if (set) register(set, value);
  });

const redactText = (set: Redactions, text: string): string =>
  set.full ? WITHHELD : redactName(set, text);

/** `redactText` for the name of a span, an event or an attribute, which a full set does not withhold: the dashboard finds log lines by them. */
function redactName(set: Redactions, text: string): string {
  set.sorted ??= [...set.values]
    .filter((value) => value.length >= MIN_REDACTED_LENGTH)
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const value of set.sorted)
    if (redacted.includes(value))
      redacted = redacted.split(value).join(REDACTED);
  if (set.sorted.length && redacted.includes("%"))
    redacted = redactEscaped(set.sorted, redacted, false);
  if (set.sorted.length && redacted.includes("+"))
    redacted = redactEscaped(set.sorted, redacted, true);
  return redacted;
}

/** The character that the escapes at `at` write, one to four bytes of UTF-8; nothing when they write none. */
function firstEscaped(
  text: string,
  at: number,
): { character: string; size: number } | undefined {
  for (let size = 3; size <= 12; size += 3) {
    const bytes = text.slice(at, at + size);
    if (bytes.length < size || !/^(?:%[0-9a-f]{2})+$/i.test(bytes))
      return undefined;
    try {
      return { character: decodeURIComponent(bytes), size };
    } catch {
      // The character needs more bytes, or is not UTF-8.
    }
  }
  return undefined;
}

/** Replaces the secrets that a URL in `text` holds percent-encoded, in part or in full; `plus` reads `+` as a space, as a form does. */
function redactEscaped(
  secrets: readonly string[],
  text: string,
  plus: boolean,
): string {
  let plain = "";
  /** Where in `text` each character of `plain` starts and ends. */
  const from: number[] = [];
  const to: number[] = [];
  const read = (characters: string, at: number, size: number) => {
    plain += characters;
    for (const _unit of characters.split("")) {
      from.push(at);
      to.push(at + size);
    }
  };
  for (let at = 0; at < text.length;) {
    const escaped = text[at] === "%" ? firstEscaped(text, at) : undefined;
    if (escaped) {
      read(escaped.character, at, escaped.size);
      at += escaped.size;
    } else {
      read(plus && text[at] === "+" ? " " : text[at]!, at, 1);
      at++;
    }
  }
  let redacted = "";
  let done = 0;
  const hits = secrets
    .flatMap((secret) => {
      const starts: [number, number][] = [];
      for (
        let start = plain.indexOf(secret);
        start >= 0;
        start = plain.indexOf(secret, start + secret.length)
      )
        starts.push([from[start]!, to[start + secret.length - 1]!]);
      return starts;
    })
    .sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  for (const [start, end] of hits) {
    if (start >= done) redacted += text.slice(done, start) + REDACTED;
    done = Math.max(done, end);
  }
  return redacted + text.slice(done);
}

function redactLeaf(set: Redactions, value: unknown): unknown {
  if (typeof value === "string")
    return set.values.has(value) ? REDACTED : redactText(set, value);
  if (typeof value === "number" || typeof value === "bigint")
    return longNumber(value) && set.values.has(String(value))
      ? REDACTED
      : value;
  return value;
}

function publicFieldsCopy(
  original: object,
  props: [PropertyKey, unknown][],
): object {
  const copy = Object.create(Object.getPrototypeOf(original));
  for (const [key, next] of props)
    Object.defineProperty(copy, key, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return copy;
}

/** A copy of `value` with every secret replaced, as far as a log line shows it; `value` itself when it holds none. */
export function redactValues<T>(set: Redactions, value: T): T {
  if (!set.full && !set.values.size) return value;
  const walking = new Set<object>();
  const done = new Map<object, unknown>();
  const visit = (value: unknown, depth: number): any => {
    if (typeof value === "function")
      return Object.keys(value).length ? "[Function]" : value;
    if (!value || typeof value !== "object") return redactLeaf(set, value);
    if (value instanceof Date)
      return set.full ||
        dateForms(value).some((form) => redactLeaf(set, form) !== form)
        ? REDACTED
        : value;
    if (walking.has(value)) return "[Circular]";
    if (done.has(value)) return done.get(value);
    if (depth > LEAF_DEPTH) return "[Object]";
    walking.add(value);
    let copy: unknown;
    try {
      copy = inside(value, depth);
    } catch {
      copy = "[Unreadable]";
    }
    walking.delete(value);
    done.set(value, copy);
    return copy;
  };
  const entries = (value: Iterable<unknown>, size: number, depth: number) => {
    const items: unknown[] = [];
    for (const item of value) {
      if (items.length === MAX_WALKED_ENTRIES) break;
      items.push(item);
    }
    const next = items.map((item) =>
      visit(item, value instanceof Map ? depth : depth + 1),
    );
    const more = size - items.length;
    const changed = more > 0 || next.some((item, i) => item !== items[i]);
    return { next, more, changed };
  };
  const inside = (value: object, depth: number): unknown => {
    if (Array.isArray(value)) {
      const { next, more, changed } = entries(value, value.length, depth);
      if (more) next.push(`... ${more} more items not shown`);
      return changed || Object.keys(value).length !== value.length
        ? next
        : value;
    }
    if (value instanceof Map || value instanceof Set) {
      const { next, more, changed } = entries(value, value.size, depth);
      if (!changed) return value;
      if (value instanceof Set) {
        if (more) next.push(`... ${more} more items not shown`);
        return new Set(next);
      }
      const map = new Map(next);
      if (more) map.set("...", `${more} more entries not shown`);
      return map;
    }
    if (value instanceof Error) {
      let text = redactText(
        set,
        String(value.stack || `${value.name}: ${value.message}`),
      );
      if (Object.keys(value).length)
        text += ` ${inspect(visit({ ...value }, depth + 1), { depth: 2 })}`;
      if (value.cause !== undefined) {
        const cause = visit(value.cause, depth + 1);
        text += `\n  [cause]: ${typeof cause === "string" ? cause : inspect(cause, { depth: 2 })}`;
      }
      return text;
    }
    const tag = Object.prototype.toString.call(value);
    if (tag !== "[object Object]") return `[${tag.slice(8, -1)}]`;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    let changed = false;
    const props: [PropertyKey, unknown][] = [];
    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = descriptors[key as any]!;
      if (!descriptor.enumerable) continue;
      const name = typeof key === "string" ? redactLeaf(set, key) : key;
      const next =
        "value" in descriptor ? visit(descriptor.value, depth + 1) : "[Getter]";
      if (name !== key || next !== descriptor.value) changed = true;
      props.push([name as PropertyKey, next]);
    }
    return changed ? publicFieldsCopy(value, props) : value;
  };
  return visit(value, 0);
}

/** `details` as JSON, in which secret bytes would be a list of numbers. */
const hiddenBytes = (set: Redactions, details: unknown): string =>
  JSON.stringify(details, function (this: any, key, value) {
    const held = this[key];
    return held instanceof Uint8Array &&
      set.values.has(Buffer.from(held).toString("base64"))
      ? REDACTED
      : value;
  });

/** An error's `details`, with every secret in its keys and values replaced; withheld once the set is full. */
function redactDetails(set: Redactions, details: unknown): unknown {
  if (details === undefined || (!set.full && !set.values.size)) return details;
  if (set.full) return WITHHELD;
  try {
    const text = JSON.stringify(details);
    if (text === undefined) return details;
    const copy = JSON.parse(hiddenBytes(set, details), (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).map(([key, child]) => [
              redactLeaf(set, key),
              child,
            ]),
          )
        : redactLeaf(set, value),
    );
    return JSON.stringify(copy) === text ? details : copy;
  } catch {
    return REDACTED;
  }
}

/** Where the failures of a call with sensitive fields are logged and reported: `log`, with the secrets replaced. */
const redactingLog = (set: Redactions, log: FailureLog): FailureLog => ({
  error: (...args) => log.error(...args.map((arg) => redactValues(set, arg))),
  report: (cause) => reporting(() => log.report(redactedCause(set, cause))),
});

/** `reporters`, each given a cause with the secrets replaced. */
export const redactingReporters = (
  reporters: ReadonlySet<ErrorReporter.ErrorReporter>,
  set: Redactions,
): ReadonlySet<ErrorReporter.ErrorReporter> =>
  new Set(
    [...reporters].map((reporter) =>
      wraps<ErrorReporter.ErrorReporter>(
        {
          ...reporter,
          report: (options) =>
            reporter.report({
              ...options,
              cause: redactedCause(set, options.cause),
            }),
        },
        reporter,
      ),
    ),
  );

/** `fiber` as a logger reads it, with the secrets replaced in its log annotations and log spans. */
const redactingFiber = <F extends Fiber.Fiber<unknown, unknown>>(
  fiber: F,
  set: Redactions,
): F =>
  Object.create(fiber, {
    getRef: {
      value: (ref: Context.Reference<unknown>) =>
        ref === References.CurrentLogAnnotations ||
        ref === References.CurrentLogSpans
          ? redactValues(set, fiber.getRef(ref))
          : fiber.getRef(ref),
    },
  });

/**
 * `loggers`, each replacing the secrets in what it is given, whichever loggers
 * the app runs with. A cause is logged as the text of it, so a secret in an
 * error message is replaced too.
 */
export const redactingLoggers = (
  loggers: ReadonlySet<Logger.Logger<unknown, any>>,
  set: Redactions,
): ReadonlySet<Logger.Logger<unknown, any>> =>
  new Set(
    [...loggers].map((logger) =>
      wraps(
        Logger.make((options) => {
          const message = Array.isArray(options.message)
            ? [...options.message]
            : [options.message];
          if (options.cause.reasons.length)
            message.push(prettyCause(options.cause));
          return logger.log({
            ...options,
            fiber: redactingFiber(options.fiber, set),
            message: message.map((part) => redactValues(set, part)),
            cause: Cause.empty,
          });
        }),
        logger,
      ),
    ),
  );

const reporterMarksFor = (set: Redactions, error: Error) => {
  const { [ErrorReporter.attributes]: attributes, ...marks } =
    reporterMarks(error);
  return {
    ...marks,
    ...(attributes && {
      [ErrorReporter.attributes]: redactValues(set, attributes),
    }),
  };
};

const redactedError = (
  set: Redactions,
  error: unknown,
  above: readonly unknown[] = [],
): unknown => {
  if (!(error instanceof Error)) return redactValues(set, error);
  if (above.includes(error)) return new Error("A cause that leads back here");
  const { name, message } = error;
  // Its stack takes the cause in, as text, so the copy's `cause` is empty. Its own, as a getter of the class may not work on a copy.
  return Object.defineProperties(
    publicFieldsCopy(error, Object.entries(redactValues(set, { ...error }))),
    {
      // Its marks count, also when the set is full and every text is withheld.
      ...Object.fromEntries(
        Object.entries(reporterMarksFor(set, error)).map(([key, value]) => [
          key,
          { value, enumerable: true },
        ]),
      ),
      name: { value: redactValues<unknown>(set, name) },
      message: { value: redactText(set, message) },
      stack: { value: redactValues<unknown>(set, error) },
      cause: { value: undefined },
      // An `AggregateError` keeps them where no copy of the fields finds them.
      ...(error instanceof AggregateError && {
        errors: {
          value: Array.isArray(error.errors)
            ? error.errors.map((each) =>
                redactedError(set, each, [...above, error]),
              )
            : [],
        },
      }),
    },
  );
};

/** What a schema refused is left out first, as its error quotes values that no field marks. */
const redactedCause = (
  set: Redactions,
  cause: Cause.Cause<unknown>,
): Cause.Cause<unknown> =>
  Cause.fromReasons(
    shownCause(cause).reasons.map((reason) =>
      withHeld(reason, (error) => {
        if (!set.full && !set.values.size) return error;
        try {
          return redactedError(set, error);
        } catch {
          return unreadable();
        }
      }),
    ),
  );

const redactedExit = (
  set: Redactions,
  exit: Exit.Exit<unknown, unknown>,
): Exit.Exit<unknown, unknown> =>
  Exit.isSuccess(exit) || (!set.full && !set.values.size)
    ? exit
    : Exit.failCause(
        Cause.fromReasons(
          exit.cause.reasons.map((reason) =>
            withHeld(reason, (error) => {
              try {
                return redactedError(set, error);
              } catch {
                return unreadable();
              }
            }),
          ),
        ),
      );

const redactedAttributes = (
  set: Redactions,
  attributes: Readonly<Record<string, unknown>>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [
      redactName(set, key),
      redactValues(set, value),
    ]),
  );

const redactedLinks = (set: Redactions, links: readonly Tracer.SpanLink[]) =>
  links.map((link) => ({
    ...link,
    attributes: redactedAttributes(set, link.attributes),
  }));

/** The calls that write to a span now. A caller's span outlives a call and may serve several, so it is patched once. */
const writers = new WeakMap<Tracer.Span, Set<Redactions>>();

/** Replaces the secrets of `set` in what is written to `span`, until `writers` loses it. */
function redactSpan(span: Tracer.Span, set: Redactions): Set<Redactions> {
  const known = writers.get(span);
  if (known) return known.add(set);
  const sets = new Set([set]);
  writers.set(span, sets);
  const hide = <T>(value: T, by: (set: Redactions, value: T) => T) => {
    let hidden = value;
    for (const each of sets) hidden = by(each, hidden);
    return hidden;
  };
  const attribute = span.attribute.bind(span);
  const event = span.event.bind(span);
  const addLinks = span.addLinks.bind(span);
  const end = span.end.bind(span);
  Object.assign(span, {
    attribute: (key: string, value: unknown) =>
      attribute(hide(key, redactName), hide(value, redactValues)),
    event: (name: string, time: bigint, attributes = {}) =>
      event(hide(name, redactName), time, hide(attributes, redactedAttributes)),
    addLinks: (links: readonly Tracer.SpanLink[]) =>
      addLinks(hide(links, redactedLinks)),
    end: (time: bigint, exit: Exit.Exit<unknown, unknown>) =>
      end(time, hide(exit, redactedExit)),
    redacting: {
      text: (value: string) => hide(value, redactName),
      tracer: (base: Tracer.Tracer) =>
        [...sets].reduce((tracer, each) => redactingTracer(tracer, each), base),
    },
  });
  return sets;
}

/** `tracer`, whose spans have the secrets replaced in all that is written to them. */
const redactingTracer = (
  tracer: Tracer.Tracer,
  set: Redactions,
): Tracer.Tracer => ({
  ...(tracer.context && { context: tracer.context.bind(tracer) }),
  span: (options) => {
    const span = tracer.span({
      ...options,
      name: redactName(set, options.name),
      links: redactedLinks(set, options.links),
    });
    redactSpan(span, set);
    return span;
  },
});

/** Runs a call whose secrets are `set`, also hiding them in what it writes to the span it runs in. */
const inRedactedSpan = <A, E, R>(
  set: Redactions,
  call: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.serviceOption(Tracer.ParentSpan), (parent) => {
    const span = Option.getOrUndefined(parent);
    // A nested call shares its caller's set, which the caller takes off.
    if (span?._tag !== "Span" || writers.get(span)?.has(set)) return call;
    return Effect.suspend(() => {
      const sets = redactSpan(span, set);
      return Effect.ensuring(
        call,
        Effect.sync(() => sets.delete(set)),
      );
    });
  });

/**
 * The stage of an action whose input or output has sensitive fields: it
 * redacts the input's values, runs the rest with them replaced in every log
 * line, span and failure, and removes the output's sensitive fields unless
 * `reveal` allows them. It removes them from the decoded output and encodes
 * what is left, since a field may have another name or place on the wire. It
 * wraps everything after it, so it sits right after the input check.
 *
 * @throws When a sensitive field could not be removed from the output without breaking its schema.
 */
export function sensitiveStage(
  config: {
    input?: Schema.ConstraintCodec<any, any> | undefined;
    output?: Schema.ConstraintCodec<any, any> | undefined;
    reveal?: Reveal<any> | undefined;
  },
  owner: string,
  /** Encodes, for the wire, an output that was checked and then lost its sensitive fields. */
  encode: (
    whole: unknown,
    left: unknown,
  ) => Effect.Effect<unknown, unknown, any>,
  /** The span of a generator `reveal`. */
  span: string,
  place: FailurePlace,
): Stage | undefined {
  const { input, output, reveal = false } = config;
  const check =
    typeof reveal === "function" ? handler(span, reveal) : undefined;
  const inputs = input && analyze(input.ast);
  const outputs = output && analyze(output.ast);
  for (const [kind, analysis] of [
    ["input", inputs],
    ["output", outputs],
  ] as const)
    if (analysis?.hidden !== undefined)
      throw new Error(
        `${owner}: the ${kind} schema marks a field Sensitive under a Suspend at '${analysis.hidden}', which sensitive fields do not follow; move the secret out of the recursive schema`,
      );
  if (!inputs?.paths.length && !outputs?.paths.length) return undefined;
  if (outputs) checkOutput(owner, outputs, reveal);
  const rewritten =
    output && outputs && reveal !== true
      ? outputs.paths.flatMap(({ segments }) =>
          rewrittenPlaces(output.ast, segments),
        )
      : [];
  return {
    name: "sensitive",
    run: (call, next) =>
      Effect.gen(function* () {
        // The loggers and reporters around the call, which the ones in it write to.
        const around = Fiber.getCurrent()!.context as Context.Context<never>;
        const set: Redactions = (yield* Effect.service(Redactions)) ?? {
          values: new Set(),
          count: 0,
        };
        const checked = Effect.gen(function* () {
          if (input) yield* registerMarked(set, input.ast, call.input);
          const result = yield* next(call);
          const paths = outputs?.paths;
          if (!output || !paths?.length || result instanceof Response)
            return result;
          yield* registerMarked(set, output.ast, result);
          const fieldsOnly = yield* exposed(output.ast, result);
          const kept = new Set<string>();
          let revealed = fieldsOnly;
          for (const { segments } of reveal === true ? [] : paths) {
            const fields = [...found(fieldsOnly, segments)].map(
              ([, , field]) => field,
            );
            const allowed = yield* Effect.forEach(
              fields,
              (field) =>
                check
                  ? check({ field, input: call.input, ctx: call.ctx }).pipe(
                      Effect.catchCause(() => Effect.succeed(false)),
                    )
                  : Effect.succeed(false),
              { concurrency: REVEAL_CONCURRENCY },
            );
            const hidden = new Set(
              fields.filter((_, i) => allowed[i] !== true),
            );
            if (rewritten.length)
              for (const field of fields)
                if (!hidden.has(field))
                  for (const place of encodedPlace(
                    output.ast,
                    segmentsOf(field),
                  ))
                    kept.add(pathOf(place));
            if (hidden.size) revealed = omit(revealed, segments, hidden);
          }
          if (call.wire) {
            let json = yield* encode(result, revealed);
            for (const place of rewritten)
              json = omit(
                json,
                place,
                new Set(
                  [...found(json, place)]
                    .map(([, , field]) => field)
                    .filter((field) => !kept.has(field)),
                ),
              );
            return json;
          }
          return revealed === fieldsOnly ? result : revealed;
        });
        const redacted = inRedactedSpan(set, checked).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            const failure = toFailure(cause, {
              logger: redactingLog(
                set,
                failureLog(
                  {
                    ...place,
                    requestId: call.ctx.requestId,
                    traceId: call.ctx.traceId,
                  },
                  () => around,
                ),
              ),
              requestId: call.ctx.requestId,
              call: call.ctx,
            });
            return Effect.fail(
              redactedCopy(failure, {
                message: redactText(set, failure.message),
                details: redactDetails(set, detailsOf(failure)),
              }),
            );
          }),
          Effect.updateService(Logger.CurrentLoggers, (loggers) =>
            redactingLoggers(loggers, set),
          ),
          Effect.updateService(Tracer.Tracer, (tracer) =>
            redactingTracer(tracer, set),
          ),
          Effect.provideService(Redactions, set),
        );
        const reporters = Context.get(
          around,
          ErrorReporter.CurrentErrorReporters,
        );
        return yield* reporters.size
          ? Effect.provideService(
              redacted,
              ErrorReporter.CurrentErrorReporters,
              redactingReporters(reporters, set),
            )
          : redacted;
      }),
  };
}
