import { Effect, Schema } from "effect";
import { webhook } from "../../src";

/** Declares a webhook from this file, so a name that another file holds collides. */
export function declareElsewhere(service: any, name: string) {
  // try/finally keeps this file's frame on the stack: a tail call would drop it.
  try {
    return webhook(service, {
      name,
      verify: () => Effect.succeed(true),
      replay: false,
      input: Schema.Struct({}),
      execute: () => Effect.void,
    });
  } finally {
  }
}
