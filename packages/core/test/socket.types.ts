// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Context, Effect, Schema } from "effect";
import { defineService, defineMiddleware } from "../src";

class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}

class TooLong extends Schema.TaggedError<TooLong>()(
  "TooLong",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

const service = defineService("chat", {
  middleware: [
    defineMiddleware({
      provides: Actor,
      resolve: () => Effect.succeed({ id: "user" }),
    }),
  ],
});
const handle = service.socket({
  name: "live",
  input: { say: Schema.String, count: Schema.Number },
  output: { message: Schema.Struct({ text: Schema.String }) },
  errors: [TooLong],
  handlers: {
    *say({ input, socket }) {
      const text: string = input;
      const id: string = (yield* Actor).id;
      // @ts-expect-error Output payloads are checked.
      socket.send("message", { text: 42 });
      // @ts-expect-error Direction is checked.
      socket.send("say", "hello");
      return yield* socket.send("message", { text: text + id });
    },
    count({ input }) {
      const number: number = input;
      void number;
      return Effect.void;
    },
  },
});
handle.emit("doc:1", "message", { text: "hi" });
handle.emit(["user:1", "team:2"], "message", { text: "hi" });
handle.kick("doc:1", { also: "user:1", reason: "removed" });
// @ts-expect-error Emit payloads are checked.
handle.emit("doc:1", "message", { text: 42 });
// @ts-expect-error Emit events are checked.
handle.emit("doc:1", "say", "hi");

// A handler emits to rooms through `socket`, with no annotation: `live.emit` inside `live`'s own declaration is circular (TS7022).
const live = service.socket({
  name: "rooms",
  input: { say: Schema.String },
  output: { message: Schema.String },
  handlers: {
    *say({ input, socket }) {
      yield* socket.emit("room:1", "message", input);
      yield* socket.kick("room:1", { also: "user:1" });
      // @ts-expect-error Emit payloads are checked.
      yield* socket.emit("room:1", "message", 42);
    },
  },
});
live.emit("room:1", "message", "hi");
