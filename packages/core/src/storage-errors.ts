import { Data } from "effect";

/** A storage could not be reached, or did not answer in time. Fails every call while it is down. A write that fails with it may still have been applied. */
export class StorageUnavailableError extends Data.TaggedError(
  "StorageUnavailableError",
)<{ readonly message: string; readonly cause?: unknown }> {}

/** A call that storage refused: a `ttlMs` that is no positive integer, a key that holds no counter, a tenant or file id that is invalid, a file that could not be written or read. */
export class StorageError extends Data.TaggedError("StorageError")<{
  readonly message: string;
}> {}
