import { Effect } from "effect";

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * The value without the keys of plain objects that hold `undefined`, as
 * `JSON.stringify` and so core drop them. Schemas encode an `undefined` to
 * `null`, so a handler's `{ domain: row.domain ?? undefined }` would put
 * `"domain": null` on the wire. Array items, class instances, `Date` and the
 * rest are left as they are.
 */
export const omitUndefined = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(omitUndefined);
  if (!isPlain(value)) return value;
  // fromEntries defines own keys, so a `__proto__` key stays a key.
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, omitUndefined(item)]),
  );
};

/**
 * Runs `run` on the value without its undefined keys. A schema that requires
 * such a key (`Schema.UndefinedOr`) refuses that, so it then runs on the value
 * as it came, and the key encodes as `null`.
 */
export const omittingUndefined =
  <A, E, R>(run: (value: unknown) => Effect.Effect<A, E, R>) =>
  (value: unknown): Effect.Effect<A, E, R> =>
    run(omitUndefined(value)).pipe(Effect.catch(() => run(value)));
