import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Result } from "effect";
import { SqlError } from "effect/sql";

const failureOf = (cause: unknown) => {
  if (!Cause.isCause(cause)) return cause;
  const failure = Cause.findError(cause);
  return Result.isSuccess(failure) ? failure.success : undefined;
};

/** Whether a failed statement broke a unique index, on SQLite or Postgres. */
export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof EffectDrizzleQueryError
    ? isUniqueViolation(failureOf(error.cause))
    : SqlError.isSqlError(error) && error.reason._tag === "UniqueViolation";
