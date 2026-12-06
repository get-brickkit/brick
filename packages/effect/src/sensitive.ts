import { inspect } from "node:util";
import { Cause, Context, Effect, Logger, Schema, SchemaAST } from "effect";
import type { Stage } from "./action";
import { handler } from "./handler";
import { defaultLogger } from "./context";
import { BrickError, redactedCopy, toFailure, ValidationError } from "./errors";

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

const isMarked = (ast: SchemaAST.AST) => ast.annotations?.[MARK] === true;

type Segment = string | null | { except: string[] };

interface SensitivePath {
  segments: Segment[];
  optional: boolean;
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

export const holdsMark = (
  ast: SchemaAST.AST,
  seen = new Set<SchemaAST.AST>(),
): boolean => {
  if (seen.has(ast)) return false;
  seen.add(ast);
  if (isMarked(ast)) return true;
  const children: readonly SchemaAST.AST[] =
    ast._tag === "Objects"
      ? [
          ...ast.propertySignatures.map(({ type }) => type),
          ...ast.indexSignatures.map(({ type }) => type),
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
  return children.some((child) => holdsMark(child, seen));
};

function collect(
  ast: SchemaAST.AST,
  segments: Segment[],
  optional: boolean,
  walk: Analysis,
): void {
  if (isMarked(ast)) {
    walk.paths.push({ segments, optional });
    return;
  }
  if (ast._tag === "Suspend") {
    if (holdsMark(ast)) walk.hidden ??= pointer(segments);
    return;
  }
  if (ast._tag === "Union") {
    for (const branch of ast.types) collect(branch, segments, optional, walk);
    return;
  }
  // A class: its instance holds the fields of the struct it wraps.
  if (ast._tag === "Declaration") {
    for (const part of ast.typeParameters)
      collect(part, segments, optional, walk);
    return;
  }
  if (ast._tag === "Objects") {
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
export function sensitivePointer(schema: Schema.Top): string | undefined {
  for (const ast of [
    Schema.toType(schema).ast,
    Schema.toCodecJson(schema).ast,
  ]) {
    const { paths, hidden } = analyze(ast);
    if (paths[0]) return pointer(paths[0].segments);
    if (hidden) return hidden;
  }
  return undefined;
}

/** Whether any part of a schema is marked `Sensitive`. */
export const hasSensitive = (schema: unknown): boolean =>
  Schema.isSchema(schema) &&
  sensitivePointer(schema as Schema.Top) !== undefined;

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
      copy ??= Array.isArray(value) ? [...value] : { ...value };
      delete copy[key];
    } else {
      const next = omit(value[key], segments, hidden, index + 1, field);
      if (next === value[key]) continue;
      copy ??= Array.isArray(value) ? [...value] : { ...value };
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

const values = (value: unknown, paths: SensitivePath[]) => {
  const all: unknown[] = [];
  for (const { segments } of paths)
    if (!segments.length) all.push(value);
    else
      for (const [parent, key] of found(value, segments)) all.push(parent[key]);
  return all;
};

/** Throws when the output could not lose its sensitive fields without breaking its schema. */
function checkOutput(
  owner: string,
  output: Analysis,
  reveal: Reveal<any> | undefined,
): void {
  if (reveal === true) return;
  for (const path of output.paths) {
    const at = pointer(path.segments);
    if (!path.optional)
      throw new Error(
        `${owner}: sensitive output field '${at}' is removed unless \`reveal\` allows it, so the schema must let it be absent: make it optional in every union branch; an array item cannot be absent (or set \`reveal: true\`)`,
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
  "@brickkit/effect/Redactions",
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

function register(set: Redactions, value: unknown, seen: Set<object>): void {
  if (typeof value === "string") {
    if (value) add(set, value);
  } else if (typeof value === "number" || typeof value === "bigint") {
    if (longNumber(value)) add(set, String(value));
  } else if (value && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) register(set, child, seen);
  }
}

/**
 * Keep a secret out of what the rest of the call logs: its log lines and its
 * error responses replace it with `[REDACTED]`. Call it as soon as `execute`
 * loads a secret, before it can be logged. It takes each string and number in
 * the value, as a `Sensitive` field's value is taken: booleans, and numbers
 * under 4 digits, are left out. Outside a call with sensitive fields it does nothing.
 *
 * @example
 * const key = yield* loadKey(input.id);
 * yield* redact(key);
 */
export const redact = (value: unknown): Effect.Effect<void> =>
  Effect.map(Effect.service(Redactions), (set) => {
    if (set) register(set, value, new Set());
  });

export function redactText(set: Redactions, text: string): string {
  if (set.full) return WITHHELD;
  set.sorted ??= [...set.values]
    .filter((value) => value.length >= MIN_REDACTED_LENGTH)
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const value of set.sorted)
    if (redacted.includes(value))
      redacted = redacted.split(value).join(REDACTED);
  return redacted;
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
  const visit = (value: any, depth: number): any => {
    if (typeof value === "function")
      return Object.keys(value).length ? "[Function]" : value;
    if (!value || typeof value !== "object") return redactLeaf(set, value);
    if (value instanceof Date) return value;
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
      const map = new Map(next as [unknown, unknown][]);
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

/** An error's `details`, with every secret in its keys and values replaced; withheld once the set is full. */
export function redactDetails(set: Redactions, details: unknown): unknown {
  if (details === undefined || (!set.full && !set.values.size)) return details;
  if (set.full) return WITHHELD;
  try {
    const text = JSON.stringify(details);
    if (text === undefined) return details;
    const copy = JSON.parse(text, (_key, value) =>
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

/** Where the failures of a call with sensitive fields are logged: the framework's logger, with the secrets replaced. */
const redactingLogger = (set: Redactions) => ({
  error: (...args: unknown[]) =>
    defaultLogger.error(...args.map((arg) => redactValues(set, arg))),
});

/**
 * `loggers`, each replacing the secrets in what it is given, whichever loggers
 * the app runs with. A cause is logged as the text of it, so a secret in an
 * error message is replaced too.
 */
const redactingLoggers = (
  loggers: ReadonlySet<Logger.Logger<unknown, any>>,
  set: Redactions,
): ReadonlySet<Logger.Logger<unknown, any>> =>
  new Set(
    [...loggers].map((logger) =>
      Logger.make((options) => {
        const message = Array.isArray(options.message)
          ? [...options.message]
          : [options.message];
        if (options.cause.reasons.length)
          message.push(Cause.pretty(options.cause));
        return logger.log({
          ...options,
          message: message.map((part) => redactValues(set, part)),
          cause: Cause.empty,
        });
      }),
    ),
  );

/**
 * The stage of an action whose input or output has sensitive fields: it
 * redacts the input's values, runs the rest with `brickLogger` replacing them
 * in every log line, and
 * redacted failures, and removes the output's sensitive fields unless
 * `reveal` allows them. It wraps everything after it, so it sits right
 * after the input check.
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
  /** The span of a generator `reveal`. */
  span = `${owner}.reveal`,
): Stage | undefined {
  const { input, output, reveal = false } = config;
  const check =
    typeof reveal === "function" ? handler(span, reveal) : undefined;
  const inputs = input && analyze(Schema.toType(input).ast);
  const outputs = output && analyze(Schema.toType(output).ast);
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
  const wireOutputs = output && analyze(Schema.toCodecJson(output).ast);
  return {
    name: "sensitive",
    run: (call, next) =>
      Effect.gen(function* () {
        const set: Redactions = (yield* Effect.service(Redactions)) ?? {
          values: new Set(),
          count: 0,
        };
        if (inputs)
          for (const value of values(call.input, inputs.paths))
            register(set, value, new Set());
        const result = yield* next(call).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            const failure = toFailure(cause, {
              logger: redactingLogger(set),
              requestId: call.ctx.requestId,
            });
            return Effect.fail(
              failure instanceof BrickError ||
                failure instanceof ValidationError
                ? redactedCopy(failure, {
                    message: redactText(set, failure.message),
                    details:
                      failure instanceof BrickError
                        ? redactDetails(set, failure.details)
                        : undefined,
                  })
                : failure,
            );
          }),
          Effect.updateService(Logger.CurrentLoggers, (loggers) =>
            redactingLoggers(loggers, set),
          ),
          Effect.provideService(Redactions, set),
        );
        const paths = (call.wire ? wireOutputs : outputs)?.paths;
        if (!paths?.length || result instanceof Response) return result;
        for (const value of values(result, paths))
          register(set, value, new Set());
        if (reveal === true) return result;
        let revealed = result;
        for (const { segments } of paths) {
          const fields = [...found(result, segments)].map(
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
          const hidden = new Set(fields.filter((_, i) => allowed[i] !== true));
          if (hidden.size) revealed = omit(revealed, segments, hidden);
        }
        return revealed;
      }),
  };
}
