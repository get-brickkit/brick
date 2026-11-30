// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Effect, Schema } from "effect";
import { defineService } from "../src";

const service = defineService("chat", {
  context: () => Effect.succeed({ user: { id: "user" } }),
});
const handle = service.socket({
  name: "live",
  input: { say: Schema.String, count: Schema.Number },
  output: { message: Schema.Struct({ text: Schema.String }) },
  errors: { TOO_LONG: { message: "Too long" } },
  handlers: {
    say({ input, ctx, socket, error }) {
      const text: string = input;
      const id: string = ctx.user.id;
      void error.TOO_LONG;
      // @ts-expect-error Only declared and standard codes.
      void error.UNKNOWN;
      // @ts-expect-error Output payloads are checked.
      socket.send("message", { text: 42 });
      // @ts-expect-error Direction is checked.
      socket.send("say", "hello");
      return socket.send("message", { text: text + id });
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
