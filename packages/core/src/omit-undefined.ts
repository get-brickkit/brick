import { Effect } from "effect";

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Whether `omitUndefined` has a key to drop: most values have none, and are then not copied. */
const holdsUndefined = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(holdsUndefined);
  if (!isPlain(value)) return false;
  for (const key of Object.keys(value))
    if (value[key] === undefined || holdsUndefined(value[key])) return true;
  return false;
};

const copyWithout = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(copyWithout);
  if (!isPlain(value)) return value;
  // fromEntries defines own keys, so a `__proto__` key stays a key.
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, copyWithout(item)]),
  );
};

/**
 * The value without the keys of plain objects that hold `undefined`, as
 * `JSON.stringify` and so core drop them. Schemas encode an `undefined` to
 * `null`, so a handler's `{ domain: row.domain ?? undefined }` would put
 * `"domain": null` on the wire. Array items, class instances, `Date` and the
 * rest are left as they are.
 */
export const omitUndefined = (value: unknown): unknown =>
  holdsUndefined(value) ? copyWithout(value) : value;

/**
 * Runs `run` on the value without its undefined keys. A schema that requires
 * such a key (`Schema.UndefinedOr`) refuses that, so it then runs on the value
 * as it came, and the key encodes as `null`.
 */
export const omittingUndefined =
  <A, E, R>(run: (value: unknown) => Effect.Effect<A, E, R>) =>
  (value: unknown): Effect.Effect<A, E, R> =>
    Effect.catchEager(run(omitUndefined(value)), () => run(value));
